import type { ReactNode } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";

import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { useOpenInfraPage } from "@/lib/infraReturnFlow";
import type { RemoteNodeTarget } from "./useRemoteNodeTarget";

export interface RemoteNodeTargetPickerProps {
  target: RemoteNodeTarget;
  onSelectNode?: (nodeId: string) => void;
  disabled?: boolean;
  label?: string;
  returnLabel: string;
}

export function RemoteNodeTargetPicker({
  target,
  onSelectNode,
  disabled = false,
  label = "安装到的远端节点（SSH）",
  returnLabel,
}: RemoteNodeTargetPickerProps): ReactNode {
  const openRemoteNodesPage = useOpenInfraPage(returnLabel);
  const { nodes, paired, current, selected, selectedNodeId, loading, error } = target;

  const unavailable =
    current ?? (!selectedNodeId && !paired.length && nodes.length === 1 ? nodes[0] : null);
  const mismatch = unavailable?.status === "fingerprint_mismatch";
  const managePath =
    error || loading
      ? "/remote-nodes"
      : mismatch
        ? `/remote-nodes?rePair=${encodeURIComponent(unavailable.id)}`
        : unavailable && !selected
          ? `/remote-nodes?node=${encodeURIComponent(unavailable.id)}`
          : nodes.length === 0
            ? "/remote-nodes?action=pair"
            : "/remote-nodes";
  const issue = error
    ? "远端节点未刷新，请检查连接后重试。"
    : mismatch
      ? `远端主机 ${unavailable.name} 指纹已变化。请核对新指纹后再继续。`
      : unavailable?.status === "pending_pair"
        ? `远端节点 ${unavailable.name} 尚未完成配对，请验证连接。`
        : selectedNodeId && !selected
          ? `原选 SSH 节点 ${current?.name ?? selectedNodeId} 已失效或已解绑。请重新选择或检查连接。`
          : paired.length === 0
            ? "暂无可用的 SSH 节点。请先在远端节点页完成配对。"
            : null;

  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">{label}</span>
          {loading ? (
            <span className="inline-flex items-center gap-1 text-muted-foreground">
              <Spinner className="size-3.5" />
              正在加载已配对节点…
            </span>
          ) : error ? (
            <Badge variant="warning">未刷新</Badge>
          ) : selected ? (
            <>
              <Badge variant="success" dot>
                已配对
              </Badge>
              <span className="font-medium text-foreground">{selected.name}</span>
            </>
          ) : paired.length > 0 ? (
            <Badge variant="outline">{paired.length} 台已配对节点可选</Badge>
          ) : (
            <Badge variant="warning" dot>
              暂无可用 SSH 节点
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled || loading}
            onClick={target.refresh}
          >
            <RefreshCw size={12} aria-hidden="true" />
            刷新
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => openRemoteNodesPage(managePath)}
          >
            <span>管理远端节点</span>
            <ExternalLink size={12} aria-hidden="true" />
          </Button>
        </div>
      </div>

      {paired.length > 0 && (
        <Select
          label={label}
          className="w-full"
          disabled={disabled || loading || error}
          placeholder="选择已配对 SSH 远端主机"
          value={current?.status === "paired" ? current.id : null}
          onValueChange={(nextId) => {
            target.select(nextId);
            onSelectNode?.(nextId);
          }}
          items={paired.map((node) => ({
            value: node.id,
            label: `${node.name} (${node.ssh_username}@${node.ssh_host}:${node.ssh_port})`,
          }))}
        />
      )}

      {!loading && issue && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-foreground"
        >
          <span>{issue}</span>
          {!error && (
            <Button
              type="button"
              size="xs"
              variant="default"
              onClick={() => openRemoteNodesPage(managePath)}
            >
              {mismatch ? "核对新指纹" : nodes.length === 0 ? "配对远端节点" : "检查连接"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
