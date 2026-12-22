import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import {
  adminMlIntegrationsApi,
  type InferenceBackendReadinessOut,
  type InferenceReadinessCheckItem,
} from "@/api/adminMlIntegrations";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import { gpuSchedulingModeShortLabel } from "@/utils/inferenceErrorCopy";

export interface InferenceReadinessChecklistProps {
  readiness: InferenceBackendReadinessOut | null;
  query?: { isFetching: boolean; isError: boolean; dataUpdatedAt: number };
  loading?: boolean;
  onRefresh?: () => void;
  onApproveAssets?: () => void;
  poolUrl?: string;
  inDialog?: boolean;
}

function advice(check: InferenceReadinessCheckItem) {
  if (check.action === "approve_assets") return "请在实例详情中选择并批准所需模型权重。";
  if (check.key === "container_health") return "请确认推理容器已启动，然后重新检查端点。";
  if (check.key === "service_pool" && check.status === "warn")
    return "如需接收新请求，请恢复接流。";
  return check.remediation;
}

export function InferenceReadinessChecklist({
  readiness,
  query,
  loading = false,
  onRefresh,
  onApproveAssets,
  poolUrl = "/model-market?tab=registry",
  inDialog = false,
}: InferenceReadinessChecklistProps): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const [resettingLedger, setResettingLedger] = useState(false);
  const isFetching = query?.isFetching ?? loading;
  const isError = query?.isError ?? false;
  const dataUpdatedAt = query?.dataUpdatedAt ?? 0;
  const gpuId = readiness?.gpu_resource_id;

  const handleResetLedger = async () => {
    if (!gpuId || resettingLedger) return;
    setResettingLedger(true);
    try {
      const res = await adminMlIntegrationsApi.resetGpuArbiterLedger(gpuId);
      pushToast({ msg: res.message, kind: "success" });
      onRefresh?.();
    } catch (err) {
      pushToast({
        msg: "重置失败，请刷新检查后重试",
        sub: err instanceof Error ? err.message : undefined,
        kind: "error",
      });
    } finally {
      setResettingLedger(false);
    }
  };

  const checks = readiness?.checks ?? [];
  const blockers = checks.filter((c) => c.status === "action_required");
  const warnings = checks.filter((c) => c.status === "warn");
  const passed = checks.filter((c) => c.status === "ok");
  const stale = isError && !!readiness;

  return (
    <section
      aria-label="推理就绪检查"
      className="flex min-w-0 flex-col gap-2 text-xs [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div role="status" className="flex flex-wrap items-center gap-2">
          {isError ? (
            <span className="text-status-danger">就绪检查失败，请重试</span>
          ) : !readiness ? (
            <span className="text-muted-foreground">
              {isFetching ? "正在检查推理就绪状态…" : "暂无就绪结果，请确认实例已启用后刷新"}
            </span>
          ) : readiness.ready ? (
            <Badge variant="success" dot>
              可正常推理
            </Badge>
          ) : (
            <>
              {blockers.length > 0 && (
                <Badge variant="danger" dot>
                  {blockers.length} 项阻塞
                </Badge>
              )}
              {warnings.length > 0 && (
                <Badge variant="warning" dot>
                  {warnings.length} 项提示
                </Badge>
              )}
            </>
          )}
          {stale && dataUpdatedAt > 0 && (
            <span className="text-muted-foreground">
              上次结果 · {new Date(dataUpdatedAt).toLocaleString("zh-CN")}
            </span>
          )}
        </div>
        {passed.length > 0 && (
          <details className="min-w-0 open:w-full">
            <summary className="w-fit cursor-pointer text-muted-foreground hover:text-foreground">
              {passed.length === checks.length
                ? `${passed.length} 项检查全部通过`
                : `查看 ${passed.length} 项通过检查`}
            </summary>
            <dl className="m-0 mt-2 grid gap-1.5">
              {passed.map((check) => (
                <div key={check.key} className="flex flex-wrap gap-x-3 gap-y-0.5">
                  <dt className="font-medium">{check.label}</dt>
                  <dd className="m-0 text-muted-foreground">{check.message}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
        {readiness && (
          <details className="min-w-0 open:w-full">
            <summary className="w-fit cursor-pointer text-muted-foreground hover:text-foreground">
              调度参数
            </summary>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
              {gpuId && (
                <span className="inline-flex min-w-0 items-center gap-1">
                  GPU：<span className="min-w-0 break-all font-mono text-foreground">{gpuId}</span>
                  <CopyValueButton value={gpuId} kind="id" label="复制 GPU 资源 ID" />
                </span>
              )}
              {gpuId && (
                <span>目标模式：{gpuSchedulingModeShortLabel(readiness.gpu_arbiter_mode)}</span>
              )}
              <span>生命周期门禁：{readiness.lifecycle_gate ?? "未上报"}</span>
            </div>
          </details>
        )}
        {onRefresh && (inDialog || isError || !readiness) && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-auto"
            onClick={onRefresh}
            disabled={isFetching}
          >
            <Icon name="refresh" size={12} className={isFetching ? "animate-spin" : undefined} />
            {isFetching ? "检查中…" : isError ? "重试" : "刷新检查"}
          </Button>
        )}
      </div>
      {[...blockers, ...warnings].map((check) => {
        const blocked = check.status === "action_required";
        const help = advice(check);
        return (
          <div
            key={check.key}
            className="flex flex-wrap items-start justify-between gap-2 border-l-2 border-border pl-3"
          >
            <div className="min-w-0 flex-1 basis-64">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{check.label}</span>
                <Badge variant={stale ? "outline" : blocked ? "danger" : "warning"}>
                  {blocked ? "需处理" : "提示"}
                </Badge>
              </div>
              <p className="m-0 mt-1">{check.message}</p>
              {help && !stale && <p className="m-0 text-muted-foreground">{help}</p>}
            </div>
            {!stale && check.action === "approve_assets" && onApproveAssets && (
              <Button type="button" size="sm" onClick={onApproveAssets}>
                审批权重资产
              </Button>
            )}
            {!stale && check.action === "open_pool" && (
              <Link className="underline underline-offset-2" to={poolUrl}>
                查看服务池
              </Link>
            )}
            {!stale &&
              check.action === "reset_gpu_ledger" &&
              readiness?.can_reset_gpu_ledger &&
              gpuId && (
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  onClick={() => void handleResetLedger()}
                  disabled={resettingLedger}
                >
                  {resettingLedger ? "正在重置…" : "重置并同步显卡账本"}
                </Button>
              )}
          </div>
        );
      })}
    </section>
  );
}
