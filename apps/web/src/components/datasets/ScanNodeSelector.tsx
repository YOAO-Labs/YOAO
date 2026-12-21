import { useEffect, useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { datasetSourcesApi } from "@/api/datasetSources";
import type { StorageScanNodeOut, StorageScanNodesOut } from "@/api/generated/types.gen";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { useAuthStore } from "@/stores/authStore";

const fieldClass =
  "h-(--sc-ctrl-h-md) w-full min-w-0 rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 font-mono text-sm leading-none text-foreground placeholder:font-sans placeholder:text-muted-foreground";
const labelClass = "block text-xs font-medium text-muted-foreground";

const PROBE_STATUS_LABELS: Record<StorageScanNodeOut["probe_status"], string> = {
  verified: "已探活",
  unprobed: "首次提交时探活",
  stale: "探活已过期",
  failed: "上次探活失败",
  missing_list_capability: "缺少目录枚举能力",
};

const STALE_REASON_LABELS: Record<string, string> = {
  location_disabled: "位置已停用",
  config_revision_changed: "位置配置已更新",
  maintenance_revision_changed: "维护状态已变更",
  probe_expired: "探活结果已过期",
};

const DENIAL_LABELS: Record<string, string> = {
  sftp_root_not_qualified:
    "此 SFTP 连接未通过只读隔离根核验（需运维在 STORAGE_SFTP_ROOTS 中配置并固定 base_path=/），不能用于持续接入。",
  location_disabled: "存储位置已停用，请先启用后再接入。",
  storage_maintenance: "存储位置当前处于维护状态，暂不能创建新来源。",
  reference_backend_not_supported: "此存储位置类型不支持持续数据源挂载。",
};

export function validateManualScanNode(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "请填写扫描节点的完整 Celery hostname。";
  if (trimmed === "api" || trimmed.startsWith("worker:") || trimmed.startsWith("agent:")) {
    return "扫描节点必须是真实的 Celery Worker hostname，不能填写 api、worker: 或 agent: 前缀。";
  }
  return null;
}

export interface ScanNodeSelectorProps {
  locationId: string;
  value: string;
  onChange: (nodeId: string) => void;
  disabled?: boolean;
  onStatusChange?: (data: StorageScanNodesOut | undefined) => void;
}

export function ScanNodeSelector({
  locationId,
  value,
  onChange,
  disabled = false,
  onStatusChange,
}: ScanNodeSelectorProps) {
  const id = useId();
  const session = useAuthStore((s) => `${s.user?.id ?? ""}/${s.sessionId ?? ""}`);
  const [manualOpen, setManualOpen] = useState(false);

  const query = useQuery({
    queryKey: ["storage-scan-nodes", session, locationId],
    queryFn: ({ signal }) => datasetSourcesApi.scanNodes(locationId, signal),
    enabled: Boolean(locationId),
    staleTime: 10_000,
  });

  const data = query.data;
  const nodes = useMemo(() => data?.nodes ?? [], [data?.nodes]);
  const usableOnlineNodes = nodes.filter((n) => n.usable && n.online);
  const singleAutoNode =
    data?.status === "ready" &&
    Boolean(data.default_node_id) &&
    usableOnlineNodes.length === 1 &&
    usableOnlineNodes[0]?.node_id === data.default_node_id
      ? usableOnlineNodes[0]
      : null;

  useEffect(() => {
    onStatusChange?.(data);
  }, [data, onStatusChange]);

  useEffect(() => {
    setManualOpen(false);
  }, [locationId]);

  useEffect(() => {
    if (!locationId || !data) return;
    if (data.status === "location_not_qualified" || data.status === "access_endpoint_offline") {
      if (value) onChange("");
      return;
    }
    if (manualOpen) return;
    if (data.default_node_id) {
      const currentValid = nodes.some((n) => n.node_id === value && n.usable && n.online);
      if (!currentValid && value !== data.default_node_id) {
        onChange(data.default_node_id);
      }
      return;
    }
    if (value && nodes.length > 0 && !nodes.some((n) => n.node_id === value)) {
      onChange("");
    }
  }, [locationId, data, nodes, value, manualOpen, onChange]);

  if (!locationId) return null;

  if (query.isLoading) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        正在检测可用扫描节点…
      </p>
    );
  }

  if (query.isError) {
    return (
      <div
        role="alert"
        className="space-y-2 rounded-md border border-border bg-status-danger-soft p-(--sc-pad-box) text-xs text-status-danger"
      >
        <div className="flex items-center justify-between gap-2">
          <span>无法获取扫描节点：{verifiedContentError(query.error)}</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className="size-3.5" aria-hidden />
            重试
          </Button>
        </div>
      </div>
    );
  }

  if (!data) return null;

  if (data.status === "location_not_qualified") {
    const reason =
      (data.reference_denial_code && DENIAL_LABELS[data.reference_denial_code]) ||
      "该存储位置暂不满足持续接入资格，不能创建来源。";
    return (
      <div
        role="alert"
        className="rounded-md border border-border bg-status-danger-soft p-(--sc-pad-box) text-xs leading-relaxed text-status-danger"
      >
        {reason}
      </div>
    );
  }

  if (data.status === "access_endpoint_offline") {
    const endpoint = data.access_endpoint;
    return (
      <div
        role="alert"
        className="space-y-2 rounded-md border border-border bg-status-warning-soft p-(--sc-pad-box) text-xs text-status-warning"
      >
        <div className="flex items-center justify-between gap-2">
          <span>
            站点 Agent{endpoint?.agent_name ? `「${endpoint.agent_name}」` : ""}
            当前离线或根目录未就绪
            {endpoint?.reason_code ? `（${endpoint.reason_code}）` : ""}，请恢复 Agent 连接后重试。
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className="size-3.5" aria-hidden />
            重新检测
          </Button>
        </div>
      </div>
    );
  }

  if (singleAutoNode && !manualOpen) {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
        data-testid="scan-node-auto-bound"
      >
        <span className="flex items-center gap-1.5">
          <span>已自动绑定扫描节点</span>
          <span className="font-mono text-foreground">{singleAutoNode.node_id}</span>
          <Badge variant={singleAutoNode.verified ? "success" : "default"}>
            {PROBE_STATUS_LABELS[singleAutoNode.probe_status]}
          </Badge>
        </span>
        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          onClick={() => setManualOpen(true)}
          disabled={disabled}
        >
          手动指定
        </button>
      </div>
    );
  }

  const showUnavailableAlert =
    data.status === "discovery_unavailable" || data.status === "no_online_workers";
  const selectedNode = nodes.find((n) => n.node_id === value);
  const manualError = manualOpen && value ? validateManualScanNode(value) : null;

  return (
    <div className="space-y-2">
      {showUnavailableAlert && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-status-warning-soft p-(--sc-pad-box) text-xs text-status-warning"
        >
          <span>
            {data.status === "discovery_unavailable"
              ? "节点发现服务暂不可用，请重试或展开手动排障。"
              : "当前没有可访问此位置的在线扫描 Worker，请检查队列与挂载配置。"}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => void query.refetch()}
            >
              <RefreshCw className="size-3.5" aria-hidden />
              重试
            </Button>
            {!manualOpen && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={disabled}
                onClick={() => setManualOpen(true)}
              >
                手动排障
              </Button>
            )}
          </div>
        </div>
      )}

      {!showUnavailableAlert && !manualOpen && nodes.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={`${id}-select`} className={labelClass}>
              扫描节点
            </label>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => void query.refetch()}
            >
              <RefreshCw className="size-3.5" aria-hidden />
              刷新
            </Button>
          </div>
          <NativeSelect
            id={`${id}-select`}
            aria-label="扫描节点"
            aria-describedby={`${id}-hint`}
            wrapperClassName="w-full"
            disabled={disabled}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          >
            <option value="" disabled hidden>
              选择在线扫描节点…
            </option>
            {nodes.map((n) => (
              <option key={n.node_id} value={n.node_id} disabled={!n.usable || !n.online}>
                {n.node_id}（{n.online ? PROBE_STATUS_LABELS[n.probe_status] : "离线"}）
              </option>
            ))}
          </NativeSelect>
          <p id={`${id}-hint`} className="text-xs leading-relaxed text-muted-foreground">
            {selectedNode
              ? selectedNode.stale_reason
                ? `${PROBE_STATUS_LABELS[selectedNode.probe_status]}（${STALE_REASON_LABELS[selectedNode.stale_reason] ?? selectedNode.stale_reason}），提交保存时将重新执行服务端探活。`
                : selectedNode.verified
                  ? "节点探活有效，提交保存时仍会核对当前位置修订。"
                  : "提交保存时将自动触发服务端探活并校验目录可读性。"
              : "发现多个候选节点，请明确指定负责扫描与同步的 Worker；系统不会按名称猜测。"}
          </p>
        </div>
      )}

      {manualOpen && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={`${id}-manual`} className={labelClass}>
              手动指定扫描节点（排障模式）
            </label>
            {nodes.length > 0 && (
              <button
                type="button"
                className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                onClick={() => setManualOpen(false)}
                disabled={disabled}
              >
                返回自动列表
              </button>
            )}
          </div>
          <input
            id={`${id}-manual`}
            aria-describedby={`${id}-manual-hint`}
            className={fieldClass}
            disabled={disabled}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="例如 celery@worker-1"
          />
          <p
            id={`${id}-manual-hint`}
            className={
              manualError
                ? "text-xs leading-relaxed text-status-danger"
                : "text-xs leading-relaxed text-muted-foreground"
            }
          >
            {manualError ??
              "填写能接收该位置直达任务的 Celery Worker hostname；提交时仍由服务端执行探活，无法绕过访问限制。"}
          </p>
        </div>
      )}
    </div>
  );
}
