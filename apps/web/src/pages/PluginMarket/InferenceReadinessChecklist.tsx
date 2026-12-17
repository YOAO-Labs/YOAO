import { useState, type ReactNode } from "react";

import {
  adminMlIntegrationsApi,
  type InferenceBackendReadinessOut,
  type InferenceReadinessCheckItem,
} from "@/api/adminMlIntegrations";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
import { gpuSchedulingModeDescription, gpuSchedulingModeLabel } from "@/utils/inferenceErrorCopy";

export interface InferenceReadinessChecklistProps {
  readiness: InferenceBackendReadinessOut | null;
  loading?: boolean;
  onRefresh?: () => void;
  onApproveAssets?: () => void;
  compact?: boolean;
}

function checkStatusMeta(status: InferenceReadinessCheckItem["status"]): {
  icon: "checkCircle" | "alert-triangle" | "circleAlert";
  iconClass: string;
  badgeClass: string;
  label: string;
} {
  if (status === "ok") {
    return {
      icon: "checkCircle",
      iconClass: "text-status-positive",
      badgeClass: "bg-status-positive-soft text-status-positive",
      label: "通过",
    };
  }
  if (status === "warn") {
    return {
      icon: "alert-triangle",
      iconClass: "text-status-caution",
      badgeClass: "bg-status-caution-soft text-status-caution",
      label: "收敛中",
    };
  }
  return {
    icon: "circleAlert",
    iconClass: "text-status-danger",
    badgeClass: "bg-status-danger-soft text-status-danger",
    label: "需处理",
  };
}

export function InferenceReadinessChecklist({
  readiness,
  loading = false,
  onRefresh,
  onApproveAssets,
  compact = false,
}: InferenceReadinessChecklistProps): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const [resettingLedger, setResettingLedger] = useState(false);

  if (loading && !readiness) {
    return <div className="py-2 text-xs text-muted-foreground">正在检查推理就绪状态…</div>;
  }
  if (!readiness) return null;

  const handleResetLedger = async () => {
    if (!readiness.gpu_resource_id || resettingLedger) return;
    setResettingLedger(true);
    try {
      const res = await adminMlIntegrationsApi.resetGpuArbiterLedger(readiness.gpu_resource_id);
      pushToast({ msg: res.message, kind: "success" });
      onRefresh?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "重置显卡账本失败";
      pushToast({ msg, kind: "error" });
    } finally {
      setResettingLedger(false);
    }
  };

  return (
    <section
      aria-label="推理就绪检查"
      className={cn("flex flex-col gap-2", compact ? "pt-2" : "pt-3")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="m-0 text-sm font-medium text-foreground">推理就绪检查</h4>
          <Badge variant={readiness.ready ? "success" : "danger"} dot>
            {readiness.ready ? "可正常推理" : "存在阻塞项"}
          </Badge>
          {readiness.gpu_resource_id && (
            <Badge
              variant={readiness.gpu_arbiter_mode === "enforce" ? "accent" : "warning"}
              title={gpuSchedulingModeDescription(readiness.gpu_arbiter_mode)}
            >
              显存调度：{gpuSchedulingModeLabel(readiness.gpu_arbiter_mode)}
            </Badge>
          )}
        </div>
        {onRefresh && (
          <Button type="button" variant="ghost" size="sm" onClick={onRefresh} disabled={loading}>
            <Icon name="refresh" size={14} className={loading ? "animate-spin" : undefined} />
            刷新检查
          </Button>
        )}
      </div>

      <p className="m-0 text-xs text-muted-foreground">{readiness.summary}</p>

      <ul className="m-0 list-none divide-y divide-border/60 p-0">
        {readiness.checks.map((check) => {
          const meta = checkStatusMeta(check.status);
          return (
            <li
              key={check.key}
              className="flex flex-col gap-1 py-2 first:pt-1 last:pb-1 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
            >
              <div className="flex min-w-0 items-start gap-2">
                <Icon
                  name={meta.icon}
                  size={15}
                  className={cn("mt-0.5 shrink-0", meta.iconClass)}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium text-foreground">{check.label}</span>
                    <span
                      className={cn(
                        "inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium leading-none",
                        meta.badgeClass,
                      )}
                    >
                      {meta.label}
                    </span>
                  </div>
                  <p className="m-0 mt-0.5 text-xs text-foreground/90">{check.message}</p>
                  {check.remediation && check.status !== "ok" && (
                    <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                      处理建议：{check.remediation}
                    </p>
                  )}
                </div>
              </div>

              {check.action === "approve_assets" && onApproveAssets && (
                <div className="shrink-0 pl-6 sm:pl-0">
                  <Button type="button" variant="default" size="sm" onClick={onApproveAssets}>
                    审批权重资产
                  </Button>
                </div>
              )}
              {check.action === "reset_gpu_ledger" && readiness.gpu_resource_id && (
                <div className="shrink-0 pl-6 sm:pl-0">
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={handleResetLedger}
                    disabled={resettingLedger}
                  >
                    {resettingLedger ? "正在重置…" : "重置并同步显卡账本"}
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none hover:text-foreground">
          查看底层调度技术参数
        </summary>
        <dl className="mt-1.5 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-3">
          <div>
            <dt className="inline text-muted-foreground">gpu_arbiter_mode: </dt>
            <dd className="m-0 inline font-mono text-foreground">
              {readiness.gpu_arbiter_mode ?? "—"}
            </dd>
          </div>
          <div>
            <dt className="inline text-muted-foreground">lifecycle_gate: </dt>
            <dd className="m-0 inline font-mono text-foreground">
              {readiness.lifecycle_gate ?? "—"}
            </dd>
          </div>
          <div className="truncate">
            <dt className="inline text-muted-foreground">gpu_resource_id: </dt>
            <dd className="m-0 inline font-mono text-foreground">
              {readiness.gpu_resource_id ?? "—"}
            </dd>
          </div>
        </dl>
      </details>
    </section>
  );
}
