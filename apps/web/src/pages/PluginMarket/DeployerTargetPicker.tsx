import type { ReactNode } from "react";
import { ExternalLink, RefreshCw, Server } from "lucide-react";

import type { PluginDeployerNodeOut } from "@/api/adminPluginDeployments";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { useOpenInfraPage } from "@/lib/infraReturnFlow";

import type { MergedDeployerNode } from "./deployerDomain";
import type { DeployerTarget } from "./useDeployerTarget";

export interface DeployerTargetPickerProps {
  target: DeployerTarget;
  label?: string;
  disabled?: boolean;
  onSelectDeployment?: (node: PluginDeployerNodeOut) => void;
  returnLabel: string;
}

function formatNodeOption(node: MergedDeployerNode): string {
  const host = node.endpointHost ? ` (${node.endpointHost})` : "";
  const transport = node.transport === "http" ? "远程" : "本机";
  const state = node.activeJobId ? "有任务" : "在线";
  const gpu = node.gpuCount ?? 0;
  const freePorts = node.freePortCount ?? 0;
  const buildTag = node.canBuildImage ? " · 支持构建" : "";
  return `${node.deployment}${host} · ${transport} · ${state} · GPU ${gpu} · 空闲端口 ${freePorts}${buildTag}`;
}

export function DeployerTargetPicker({
  target,
  label = "目标部署节点",
  disabled = false,
  onSelectDeployment,
  returnLabel,
}: DeployerTargetPickerProps): ReactNode {
  const openDeployersPage = useOpenInfraPage(returnLabel);
  const { nodes, eligible, selected, focusNode, issue, ready, loading } = target;
  const canPair = ready && nodes.length === 0 && !target.choice;

  const managePath = canPair
    ? "/plugins/deployers?action=pair"
    : focusNode?.requiresInspection
      ? `/plugins/deployers?tab=jobs&deployment=${encodeURIComponent(focusNode.deployment)}&requires_inspection=true`
      : focusNode && !focusNode.hasIdentityConflict
        ? `/plugins/deployers?node=${encodeURIComponent(focusNode.deployment)}`
        : "/plugins/deployers";
  const showSelect = eligible.length > 1 || (eligible.length === 1 && !selected);

  return (
    <div className="flex flex-col gap-2 border-b border-border pb-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">{label}</span>
          {loading ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <Spinner className="size-3.5" />
              正在检测部署器
            </span>
          ) : issue ? (
            <Badge variant="warning" dot>
              {target.error ? "未刷新" : canPair ? "无在线部署器" : "当前目标不可用"}
            </Badge>
          ) : (
            <Badge variant="success" dot>
              {eligible.length > 1 ? `${eligible.length} 台部署节点在线` : "部署器在线"}
            </Badge>
          )}
          {selected ? (
            <>
              <span className="inline-flex items-center gap-1 font-mono text-foreground">
                <Server size={12} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                {selected.deployment}
                {selected.endpointHost ? ` (${selected.endpointHost})` : ""}
              </span>
              <span className="font-sans tabular-nums text-muted-foreground">
                GPU {selected.gpuCount} · 空闲端口 {selected.freePortCount}/
                {selected.allowedPortCount}
              </span>
            </>
          ) : target.choice ? (
            <span className="font-mono text-foreground">{target.choice.deployment}</span>
          ) : null}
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
            onClick={() => openDeployersPage(managePath)}
          >
            <span>管理部署器</span>
            <ExternalLink size={12} aria-hidden="true" />
          </Button>
        </div>
      </div>

      {showSelect && (
        <Select
          label={label}
          className="w-full"
          placeholder="选择执行部署的主机"
          disabled={disabled || !ready}
          value={selected?.deployment ?? null}
          onValueChange={(next) => {
            const node = target.select(next);
            if (node) onSelectDeployment?.(node);
          }}
          items={eligible.map((node) => ({
            value: node.deployment,
            label: formatNodeOption(node),
          }))}
        />
      )}

      {!loading && issue && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground"
        >
          <span>{issue}</span>
          {!target.error && (
            <Button
              type="button"
              size="xs"
              variant="default"
              onClick={() => openDeployersPage(managePath)}
            >
              {canPair
                ? "配对部署器"
                : focusNode?.requiresInspection
                  ? "处理待核查任务"
                  : "检查连接"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
