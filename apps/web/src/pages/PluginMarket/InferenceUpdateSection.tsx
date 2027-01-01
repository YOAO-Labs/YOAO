import { ArrowUpCircle, Hammer, RefreshCw } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  type PluginInstallationUpdateStatusOut,
  type PluginUiApprovalDiffOut,
  type PluginUpdateApplyIn,
  type PluginUpdateLastResultOut,
  type PluginUpdatePolicy,
} from "@/api/adminPluginDeployments";
import { ApiError } from "@/api/client";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import {
  hasCheckedSource,
  needsSourceApproval,
  resolveEffectiveCutoverStrategy,
} from "./pluginUpdateHelpers";
import { pinnedGitSource } from "./useUvSource";
import {
  ManagedPanelAttachment,
  panelForTarget,
  type PanelAttachment,
} from "./ManagedPanelAttachment";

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

const CLASSIFICATION_LABEL: Record<
  PluginInstallationUpdateStatusOut["change_classification"],
  string
> = {
  none: "已是最新",
  metadata_only: "仅元数据变化",
  new_version: "发现新版本",
  tag_digest_drift: "同名标签摘要已变化",
  incompatible: "候选版本需人工核准",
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
  remote_node_not_paired: "该远端实例对应的节点未配对或指纹已变化，请先重新配对后再更新。",
  plugin_update_incompatible: "存在不兼容变更，请先勾选允许不兼容升级确认项。",
  plugin_update_permission_reconfirm_required: "权限或来源范围发生变化，请先勾选重确认项。",
  plugin_update_strict_approval_required: "当前安全档要求先勾选人工审批确认项。",
  plugin_update_interruption_unconfirmed: "当前切流策略会产生短暂中断，请先勾选中断确认项。",
  plugin_update_no_candidate: "未找到可用的候选升级制品，请先检查上游更新。",
  plugin_update_source_approval_required: "请重新检查并授权本次源码快照。",
  plugin_deploy_conflict: "当前节点或实例已有部署任务正在运行，请稍后重试。",
};

const POLL_INTERVAL_MS = 2000;

function formatApplyError(err: unknown): string {
  if (err instanceof ApiError && err.code && APPLY_ERROR_CODE_MESSAGES[err.code]) {
    return APPLY_ERROR_CODE_MESSAGES[err.code];
  }
  return err instanceof Error ? err.message : "提交更新任务失败。";
}

function suggestTrackedImageRef(
  installedArtifact?: string | null,
  runningArtifact?: string | null,
): string {
  const raw = (runningArtifact || installedArtifact || "").trim();
  if (!raw) return "127.0.0.1:5050/yoao/<plugin>:latest";
  const withoutDigest = raw.includes("@sha256:") ? raw.split("@sha256:", 1)[0] : raw;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  const repoOnly = lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
  return `${repoOnly}:latest`;
}

function renderVersionWithDigest(version?: string | null, digest?: string | null): ReactNode {
  return (
    <>
      <span className="font-mono">{version || "-"}</span>
      {digest && <span className="block break-all font-mono text-muted-foreground">{digest}</span>}
    </>
  );
}

function SourceUpdateDetails({ status }: { status: PluginInstallationUpdateStatusOut }) {
  const tracked = status.tracked_source;
  const git = pinnedGitSource(tracked?.git_source);
  const candidate = pinnedGitSource(status.candidate_git_source);
  const local = status.candidate_local_source;
  return (
    <div className="flex min-w-0 flex-col gap-1 break-all text-xs text-muted-foreground">
      {git && (
        <span>
          跟踪仓库：{git.repo} · {git.ref} · {git.subdir}
        </span>
      )}
      {tracked?.local_source && <span>跟踪路径：{tracked.local_source.path}</span>}
      {status.installed_commit_sha && <span>已安装提交：{status.installed_commit_sha}</span>}
      {status.installed_source_tree_sha256 && (
        <span>已安装源码 SHA-256：{status.installed_source_tree_sha256}</span>
      )}
      {candidate && (
        <span>
          候选仓库：{candidate.repo} · {candidate.ref} · {candidate.subdir}
        </span>
      )}
      {local && <span>候选路径：{local.path}</span>}
      {local?.offline_bundle_sha256 && (
        <span>候选离线包 SHA-256：{local.offline_bundle_sha256}</span>
      )}
      {status.upstream_commit_sha && <span>上游提交：{status.upstream_commit_sha}</span>}
      {status.upstream_source_tree_sha256 && (
        <span>上游源码 SHA-256：{status.upstream_source_tree_sha256}</span>
      )}
      {status.update_available && !hasCheckedSource(status) && (
        <span className="text-status-caution">候选源码尚未核实，请重新检查上游更新。</span>
      )}
    </div>
  );
}

function UiApprovalDiffDetails({ diff }: { diff: PluginUiApprovalDiffOut }) {
  if (!diff.has_changes) return null;
  const unverified = diff.missing_capabilities.includes("ui_manifest_unverified");
  return (
    <div
      data-testid="plugin-ui-approval-diff"
      className="flex flex-col gap-2 border-t border-border pt-3 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">工作台面板与 RPC 授权差异</span>
        {unverified ? (
          <Badge variant="warning">候选 UI 声明尚未核实</Badge>
        ) : !diff.compatible ? (
          <Badge variant="warning">存在不兼容声明</Badge>
        ) : diff.permissions_expanded ? (
          <Badge variant="warning">权限范围扩大，需重新核准</Badge>
        ) : (
          <Badge variant="default">仅文案或兼容变更</Badge>
        )}
      </div>

      {unverified ? (
        <p className="m-0 text-status-caution">当前制品无法证明 UI 权限范围，已暂停自动升级。</p>
      ) : diff.missing_capabilities.length > 0 ? (
        <div
          role="alert"
          className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-status-danger"
        >
          缺少宿主能力：
          <span className="font-mono">{diff.missing_capabilities.join(", ")}</span>
        </div>
      ) : null}

      {diff.panels_added.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-status-caution">新增面板</span>
          <ul className="m-0 list-disc pl-4 text-muted-foreground">
            {diff.panels_added.map((panel) => (
              <li key={panel.id}>
                <span className="font-mono text-foreground">{panel.id}</span>
                {panel.title ? `（${panel.title}）` : ""} · 上下文{" "}
                <span className="font-mono">{panel.contexts.join(", ")}</span> · 方法{" "}
                <span className="font-mono">{panel.methods.join(", ")}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {diff.panels_removed.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-muted-foreground">移除面板</span>
          <ul className="m-0 list-disc pl-4 text-muted-foreground">
            {diff.panels_removed.map((panel) => (
              <li key={panel.id}>
                <span className="font-mono text-foreground">{panel.id}</span>
                {panel.title ? `（${panel.title}）` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}

      {diff.panels_changed.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-foreground">变更面板</span>
          <ul className="m-0 list-disc pl-4 text-muted-foreground">
            {diff.panels_changed.map((panel) => (
              <li key={panel.id}>
                <span className="font-mono text-foreground">{panel.id}</span>
                {panel.old_title !== panel.new_title
                  ? `（标题：${panel.old_title} → ${panel.new_title}）`
                  : ""}
                {panel.contexts_added.length > 0 && (
                  <span className="text-status-caution">
                    {" "}
                    · 新增上下文{" "}
                    <span className="font-mono">{panel.contexts_added.join(", ")}</span>
                  </span>
                )}
                {panel.contexts_removed.length > 0 && (
                  <span>
                    {" "}
                    · 移除上下文{" "}
                    <span className="font-mono">{panel.contexts_removed.join(", ")}</span>
                  </span>
                )}
                {panel.methods_added.length > 0 && (
                  <span className="text-status-caution">
                    {" "}
                    · 新增方法 <span className="font-mono">{panel.methods_added.join(", ")}</span>
                  </span>
                )}
                {panel.methods_removed.length > 0 && (
                  <span>
                    {" "}
                    · 移除方法 <span className="font-mono">{panel.methods_removed.join(", ")}</span>
                  </span>
                )}
                {(panel.proposal_methods_added?.length ?? 0) > 0 && (
                  <span className="text-status-caution">
                    {" "}
                    · 新增写提案方法{" "}
                    <span className="font-mono">
                      {(panel.proposal_methods_added ?? []).join(", ")}
                    </span>
                  </span>
                )}
                {(panel.proposal_methods_removed?.length ?? 0) > 0 && (
                  <span>
                    {" "}
                    · 移除写提案方法{" "}
                    <span className="font-mono">
                      {(panel.proposal_methods_removed ?? []).join(", ")}
                    </span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {diff.methods_added.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-status-caution">新增 RPC 方法</span>
          <ul className="m-0 list-disc pl-4 text-muted-foreground">
            {diff.methods_added.map((method) => (
              <li key={method.name}>
                <span className="font-mono text-foreground">{method.name}</span> ·{" "}
                {method.read_only ? "只读" : "写意图"} · 输出{" "}
                <span className="font-mono">{method.output_kind || "ui_view"}</span>
                {method.input_fields.length > 0 && (
                  <>
                    {" "}
                    · 输入字段 <span className="font-mono">{method.input_fields.join(", ")}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {diff.methods_removed.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-muted-foreground">移除 RPC 方法</span>
          <ul className="m-0 list-disc pl-4 text-muted-foreground">
            {diff.methods_removed.map((method) => (
              <li key={method.name}>
                <span className="font-mono text-foreground">{method.name}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {diff.methods_changed.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-foreground">变更 RPC 方法</span>
          <ul className="m-0 list-disc pl-4 text-muted-foreground">
            {diff.methods_changed.map((method) => (
              <li key={method.name}>
                <span className="font-mono text-foreground">{method.name}</span>
                {method.input_scope_expanded && (
                  <span className="text-status-caution">
                    {" "}
                    · 输入范围扩大（
                    <span className="font-mono">{method.new_input_fields.join(", ") || "-"}</span>）
                  </span>
                )}
                {method.old_timeout_ms !== method.new_timeout_ms && (
                  <span>
                    {" "}
                    · 超时 <span className="font-mono">{method.old_timeout_ms}ms</span> →{" "}
                    <span className="font-mono">{method.new_timeout_ms}ms</span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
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
  autoScroll?: boolean;
  onSuperseded?: (newInstallationId: string) => void;
  onWritableChange?: (installationId: string | null) => void;
  onRefresh?: () => void;
  onStatusChanged?: () => void;
  onOpenBuildImage?: (catalogId?: string, displayName?: string) => void;
}

export function InferenceUpdateSection(props: InferenceUpdateSectionProps): ReactNode {
  return <InstallationUpdates key={props.installationId} {...props} />;
}

function InstallationUpdates({
  installationId,
  isGpuInstance,
  readOnly,
  autoScroll = false,
  onSuperseded,
  onWritableChange,
  onRefresh,
  onStatusChanged,
  onOpenBuildImage,
}: InferenceUpdateSectionProps): ReactNode {
  const idPrefix = useId();
  const sectionRef = useRef<HTMLElement | null>(null);
  const [view, setView] = useState<UpdateView>({ kind: "loading" });
  const [action, setAction] = useState<"check" | "policy" | "apply" | null>(null);
  const checking = action === "check";
  const applying = action === "apply";

  const [confirmInterruption, setConfirmInterruption] = useState(false);
  const [selectedPanel, setSelectedPanel] = useState<PanelAttachment | null>(null);
  const [reconfirmed, setReconfirmed] = useState<PluginInstallationUpdateStatusOut | null>(null);
  const [approvedIncompatible, setApprovedIncompatible] =
    useState<PluginInstallationUpdateStatusOut | null>(null);
  const [confirmStrictApproval, setConfirmStrictApproval] = useState(false);
  const [approvedSource, setApprovedSource] = useState<PluginInstallationUpdateStatusOut | null>(
    null,
  );
  const [trackedRefDraft, setTrackedRefDraft] = useState("");
  const [trackedRefDirty, setTrackedRefDirty] = useState(false);

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const status = view.kind === "current" ? view.status : null;
  const attachment = status
    ? panelForTarget(selectedPanel, status.execution_mode, status.plugin_id)
    : null;
  const confirmReconfirm = status !== null && status === reconfirmed;
  const allowIncompatible = status !== null && status === approvedIncompatible;
  const displayedTrackedRef = trackedRefDirty ? trackedRefDraft : (status?.tracked_image_ref ?? "");
  const uv = status?.execution_mode === "uv_venv";
  const sourceApprovalRequired = status && needsSourceApproval(status);
  const sourceApproved = !!sourceApprovalRequired && status === approvedSource;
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
    if (!autoScroll || !sectionRef.current) return;
    if (typeof sectionRef.current.scrollIntoView !== "function") return;
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    sectionRef.current.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "start",
    });
  }, [autoScroll, installationId]);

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
    setApprovedSource(null);
    setConfirmInterruption(false);
    setReconfirmed(null);
    setApprovedIncompatible(null);
    setConfirmStrictApproval(false);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await adminPluginDeploymentsApi.checkUpstreamUpdates({
        installation_id: installationId,
        sync_catalog: true,
      });
      const next = resolveUpdateView(installationId, res.items);
      setView(next);
      onStatusChanged?.();
      if (next.kind !== "current") return;
      if (!next.status.offline && !next.status.last_check_error) {
        setNotice(uv ? "已检查插件源码快照。" : "已完成上游版本与制品摘要检查。");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "检查上游更新失败。";
      if (uv) {
        setView({
          kind: "current",
          status: { ...status, last_checked_at: null, last_check_error: message },
        });
      } else {
        setErrorMsg(message);
      }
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

  const handleSaveTrackedImageRef = async () => {
    if (!status) return;
    setAction("policy");
    setErrorMsg(null);
    setNotice(null);
    const trimmed = displayedTrackedRef.trim();
    try {
      const updated = await adminPluginDeploymentsApi.setUpdatePolicy(installationId, {
        policy: status.policy,
        tracked_image_ref: trimmed,
      });
      setTrackedRefDirty(false);
      if (trimmed) {
        const checked = await adminPluginDeploymentsApi.checkUpstreamUpdates({
          installation_id: installationId,
          sync_catalog: false,
        });
        const nextView = resolveUpdateView(installationId, checked.items);
        setView(nextView);
        onStatusChanged?.();
        setNotice("已保存跟踪镜像引用并完成仓库摘要检查。");
      } else {
        const nextView = resolveUpdateView(installationId, [updated]);
        setView(nextView);
        onStatusChanged?.();
        setNotice("已清除自定义跟踪镜像引用。");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存跟踪镜像引用失败。");
    } finally {
      setAction(null);
    }
  };

  const effectiveStrategy = status ? resolveEffectiveCutoverStrategy(status, isGpuInstance) : null;
  const needsInterruptionConfirm =
    Boolean(status?.interruption_expected) || effectiveStrategy === "drain_and_replace";

  const handleApplyUpdate = async () => {
    if (!status || !hasCheckedSource(status) || (sourceApprovalRequired && !sourceApproved)) return;
    if (attachment && attachment.state !== "ready") return;
    setAction("apply");
    setApprovedSource(null);
    setErrorMsg(null);
    setNotice(null);
    try {
      const payload: PluginUpdateApplyIn = {
        ...(attachment ? { panel_bundle: attachment.bundle } : {}),
        ...(status.last_checked_at ? { checked_at: status.last_checked_at } : {}),
        ...(sourceApproved ? { approved_source_snapshot: sourceApproved } : {}),
        cutover_strategy: effectiveStrategy,
        confirm_interruption: needsInterruptionConfirm ? confirmInterruption : false,
        confirm_permission_expansion: status.requires_reconfirmation ? confirmReconfirm : false,
        allow_incompatible: !status.compatible ? allowIncompatible : false,
        confirm_strict_approval: status.requires_approval ? confirmStrictApproval : false,
        defer_when_busy: true,
      };

      const job = await adminPluginDeploymentsApi.applyUpdate(installationId, payload);
      setSelectedPanel(null);
      onStatusChanged?.();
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
  const trackedRefInputId = `${idPrefix}-tracked-image-ref`;
  const trackedRefHintId = `${idPrefix}-tracked-image-hint`;
  const suggestedTrackedRef = suggestTrackedImageRef(
    status?.installed_digest,
    status?.tracked_image_ref,
  );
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
    <section ref={sectionRef} className="flex flex-col gap-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="m-0 text-sm font-semibold text-foreground">版本与上游更新</h3>
          {!readOnly && status && (
            <Badge
              variant={
                status.offline || status.last_check_error || status.target_supported === false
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
                : status.target_supported === false
                  ? "当前机器不支持"
                  : status.last_check_error
                    ? "检查失败"
                    : !status.last_successful_check_at && status.change_classification === "none"
                      ? "尚未检查"
                      : uv && status.change_classification === "tag_digest_drift"
                        ? "源码已变化"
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
          {checking ? <Spinner className="size-3.5" /> : <RefreshCw size={12} aria-hidden="true" />}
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
                      uv ? null : status.upstream_digest,
                    )
                  ) : (
                    <span className="text-muted-foreground">未检测到</span>
                  )}
                </dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">已安装版本</dt>
                <dd className="m-0 text-xs text-foreground">
                  {renderVersionWithDigest(
                    status.installed_version,
                    uv ? null : status.installed_digest,
                  )}
                </dd>
              </div>
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">实际运行版本</dt>
                <dd className="m-0 text-xs text-foreground">
                  {renderVersionWithDigest(
                    status.running_version,
                    uv ? null : status.running_digest,
                  )}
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

          {uv && <SourceUpdateDetails status={status} />}

          {status.ui_approval_diff && <UiApprovalDiffDetails diff={status.ui_approval_diff} />}

          {(status.offline || status.last_check_error || (!uv && status.candidate_artifact)) && (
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
              {!uv && status.candidate_artifact && (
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
                {uv && status.policy === "notify_only"
                  ? "仅提示插件源码变化。版本号不变时也会检查源码摘要。"
                  : POLICY_HINTS[status.policy]}
              </span>
              {status.execution_mode === "container" && (
                <div className="mt-2 flex flex-col gap-1">
                  <label
                    htmlFor={trackedRefInputId}
                    className="text-xs font-medium text-foreground"
                  >
                    跟踪镜像引用（自建 / Compose 容器）
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      id={trackedRefInputId}
                      type="text"
                      value={displayedTrackedRef}
                      disabled={!writable}
                      aria-describedby={trackedRefHintId}
                      placeholder={suggestedTrackedRef}
                      onChange={(e) => {
                        setTrackedRefDirty(true);
                        setTrackedRefDraft(e.target.value);
                      }}
                      className="h-(--sc-ctrl-h-sm) min-w-0 flex-1 rounded-md border border-border bg-card px-(--sc-ctrl-px-sm) font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      disabled={!writable}
                      onClick={() => void handleSaveTrackedImageRef()}
                    >
                      {action === "policy" ? <Spinner className="size-3.5" /> : null}
                      保存并检查
                    </Button>
                    {onOpenBuildImage && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={!writable}
                        onClick={() => onOpenBuildImage(status.plugin_id)}
                      >
                        <Hammer size={13} aria-hidden="true" />
                        重新构建镜像
                      </Button>
                    )}
                  </div>
                  <span id={trackedRefHintId} className="text-xs text-muted-foreground">
                    填写本地或私有镜像仓库标签（如{" "}
                    <span className="font-mono">127.0.0.1:5050/yoao/sam3-plugin:latest</span>
                    ）；推送新镜像或点击「重新构建镜像」后再点「检查上游更新」即可一键切流升级。
                  </span>
                </div>
              )}
              {blockedReasons}
            </div>
          )}

          {status.can_platform_update &&
            status.update_available &&
            sourceApprovalRequired &&
            hasCheckedSource(status) && (
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={sourceApproved}
                  disabled={!writable}
                  onCheckedChange={(checked) => setApprovedSource(checked === true ? status : null)}
                  data-agent-confirm="授权目标机构建并运行候选源码快照"
                />
                <span>我已核对来源和摘要，授权目标机构建并运行此候选源码快照</span>
              </label>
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
                disabled={!writable}
                onCheckedChange={(checked) => setReconfirmed(checked === true ? status : null)}
              />
              <span>确认权限或来源范围变更（{status.reconfirmation_reasons.join("；")}）</span>
            </label>
          )}

          {status.can_platform_update && !status.compatible && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={allowIncompatible}
                disabled={!writable}
                onCheckedChange={(checked) =>
                  setApprovedIncompatible(checked === true ? status : null)
                }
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

          {status.can_platform_update && status.update_available && (
            <ManagedPanelAttachment
              value={attachment}
              onChange={setSelectedPanel}
              disabled={!writable}
            />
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
                  !hasCheckedSource(status) ||
                  (attachment !== null && attachment.state !== "ready") ||
                  (sourceApprovalRequired && !sourceApproved) ||
                  (needsInterruptionConfirm && !confirmInterruption) ||
                  (status.requires_reconfirmation && !confirmReconfirm) ||
                  (!status.compatible && !allowIncompatible) ||
                  (status.requires_approval && !confirmStrictApproval)
                }
                onClick={() => void handleApplyUpdate()}
              >
                {applying ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <ArrowUpCircle size={14} aria-hidden="true" />
                )}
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
                  : uv
                    ? "请检查节点与源码来源后重试。"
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
