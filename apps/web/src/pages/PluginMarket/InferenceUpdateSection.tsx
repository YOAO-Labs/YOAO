import { RefreshCw, ArrowUpCircle } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  type PluginInstallationUpdateStatusOut,
  type PluginUpdatePolicy,
} from "@/api/adminPluginDeployments";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";

const POLICY_OPTIONS: Array<{ value: PluginUpdatePolicy; label: string }> = [
  { value: "notify_only", label: "跟随稳定版 · 仅提醒（默认）" },
  { value: "auto_compatible_idle", label: "空闲时自动更新兼容版本" },
  { value: "follow_dev", label: "跟随开发分支（仅跟踪不自动执行）" },
  { value: "pinned", label: "固定当前版本" },
  { value: "external_manual", label: "外部自行维护（仅提示变化）" },
];

const CLASSIFICATION_LABEL: Record<
  PluginInstallationUpdateStatusOut["change_classification"],
  string
> = {
  none: "已是最新",
  metadata_only: "仅文档或图标变化（无需重装）",
  new_version: "发现上游新版本",
  tag_digest_drift: "同名标签制品摘要已变化",
  incompatible: "发现不兼容主版本更新",
};

function shortDigest(digest?: string | null): string {
  if (!digest) return "-";
  return digest.length > 19 ? digest.slice(0, 19) : digest;
}

export interface InferenceUpdateSectionProps {
  installationId: string;
  isGpuInstance: boolean;
}

export function InferenceUpdateSection({
  installationId,
  isGpuInstance,
}: InferenceUpdateSectionProps): ReactNode {
  const idPrefix = useId();
  const [status, setStatus] = useState<PluginInstallationUpdateStatusOut | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [applying, setApplying] = useState(false);
  const [confirmReconfirm, setConfirmReconfirm] = useState(false);
  const [allowIncompatible, setAllowIncompatible] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    setNotice(null);
    setConfirmReconfirm(false);
    setAllowIncompatible(false);
    void adminPluginDeploymentsApi
      .getUpdateStatuses()
      .then((res) => {
        if (!active) return;
        const found = res.items.find((item) => item.installation_id === installationId) ?? null;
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
  }, [installationId]);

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

  const handleApplyUpdate = async () => {
    setApplying(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const job = await adminPluginDeploymentsApi.applyUpdate(installationId, {
        cutover_strategy: isGpuInstance ? "drain_and_replace" : "blue_green",
        confirm_permission_expansion: confirmReconfirm,
        allow_incompatible: allowIncompatible,
        defer_when_busy: status?.policy === "auto_compatible_idle",
      });
      setNotice(`已提交受控更新任务（${job.id}），候选版本通过探活与试跑后切流，失败将自动回滚。`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "提交更新任务失败。");
    } finally {
      setApplying(false);
    }
  };

  const policyHintId = `${idPrefix}-policy-hint`;

  return (
    <section className="flex flex-col gap-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="m-0 text-sm font-semibold text-foreground">版本与上游更新</h3>
          {status && (
            <Badge
              variant={
                status.update_available ? (status.compatible ? "accent" : "warning") : "default"
              }
            >
              {CLASSIFICATION_LABEL[status.change_classification]}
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
          <dl className="m-0 grid grid-cols-3 gap-3 max-sm:grid-cols-1">
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">上游可用版本</dt>
              <dd className="m-0 text-xs text-foreground">
                {status.upstream_available_version ? (
                  <span className="font-mono">
                    {status.upstream_available_version}
                    {status.upstream_digest ? ` · ${shortDigest(status.upstream_digest)}` : ""}
                  </span>
                ) : (
                  <span className="text-muted-foreground">未检测到</span>
                )}
              </dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">已安装版本</dt>
              <dd className="m-0 font-mono text-xs text-foreground">
                {status.installed_version || "-"}
                {status.installed_digest ? ` · ${shortDigest(status.installed_digest)}` : ""}
              </dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">实际运行版本</dt>
              <dd className="m-0 font-mono text-xs text-foreground">
                {status.running_version || "-"}
                {status.running_digest ? ` · ${shortDigest(status.running_digest)}` : ""}
              </dd>
            </div>
          </dl>

          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span>
              上次成功检查：
              {status.last_successful_check_at ? (
                <span className="font-mono text-foreground">{status.last_successful_check_at}</span>
              ) : (
                <span className="text-foreground">尚未检查</span>
              )}
            </span>
            {status.offline && (
              <span className="text-status-warning">
                当前处于离线或上游不可达状态
                {status.last_check_error ? `（${status.last_check_error}）` : ""}
              </span>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-foreground">更新策略</span>
            <Select
              label="更新策略"
              className="w-full"
              value={status.policy}
              disabled={savingPolicy || status.execution_mode === "direct"}
              onValueChange={(next) => void handlePolicyChange(next)}
              items={POLICY_OPTIONS}
            />
            <span id={policyHintId} className="text-xs text-muted-foreground">
              跟踪分支不等于自动执行；严格安全档仍保留人工审批，外部服务仅提醒变化。
            </span>
          </div>

          {status.requires_reconfirmation && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={confirmReconfirm}
                onCheckedChange={(v) => setConfirmReconfirm(Boolean(v))}
              />
              <span>确认权限或来源范围变更（{status.reconfirmation_reasons.join("；")}）</span>
            </label>
          )}

          {!status.compatible && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={allowIncompatible}
                onCheckedChange={(v) => setAllowIncompatible(Boolean(v))}
              />
              <span>{status.incompatibility_reason || "已知悉存在不兼容变更，仍允许继续升级"}</span>
            </label>
          )}

          {isGpuInstance && status.update_available && status.can_platform_update && (
            <p className="m-0 text-xs text-muted-foreground">
              单卡显存无法并行容纳双份模型时，将先排空在途请求再替换，期间存在短暂推理中断。
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={
                applying ||
                !status.update_available ||
                !status.can_platform_update ||
                status.requires_reauth ||
                (status.requires_reconfirmation && !confirmReconfirm) ||
                (!status.compatible && !allowIncompatible)
              }
              onClick={() => void handleApplyUpdate()}
            >
              {applying ? <Spinner className="size-3.5" /> : <ArrowUpCircle size={14} />}
              {applying ? "提交更新中…" : "一键更新（试跑后切流，失败自动回滚）"}
            </Button>
            {!status.can_platform_update && (
              <span className="text-xs text-muted-foreground">
                外部自行维护的服务请前往目标主机手动升级后刷新探活。
              </span>
            )}
            {status.requires_reauth && (
              <span className="text-xs text-status-warning">
                缺少远端 SSH 授权，请先重新认证后再执行更新。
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
