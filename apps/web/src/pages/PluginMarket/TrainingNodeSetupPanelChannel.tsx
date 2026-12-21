import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2Off, RefreshCw } from "lucide-react";
import { useId, useState } from "react";

import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
  type PluginDeployerNodeOut,
} from "@/api/adminPluginDeployments";
import {
  adminTrainingNodesApi,
  type AuthorizeTrainingDataChannelIn,
  type TrainingDataChannelOut,
  type TrainingDataChannelStatusOut,
} from "@/api/adminTrainingNodes";
import { Select } from "@/components/shadcn/ui/select";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { DataChannelForm } from "./DataChannelForm";

type TrainingChannelView = Pick<TrainingDataChannelStatusOut, "channel"> &
  Partial<Pick<TrainingDataChannelStatusOut, "mode" | "detail">>;

const CHANNEL_LABELS: Record<TrainingDataChannelOut["state"], string> = {
  authorized: "已授权，等待建立通道",
  connecting: "连接中，等待数据与控制回程验证",
  connected: "训练通道已连接",
  disconnected: "训练通道已断开",
  revoked: "训练通道已撤销",
  expired: "训练通道授权已过期",
};

function channelState(status: TrainingChannelView | undefined) {
  const state = status?.channel?.state;
  if (state === "connected" && status?.mode !== "ssh_data_channel") return "connecting";
  return state;
}

function TrainingChannelAuthorization({
  defaultPort,
  disabled,
  onAuthorize,
}: {
  defaultPort: number;
  disabled: boolean;
  onAuthorize: (payload: AuthorizeTrainingDataChannelIn) => void;
}) {
  const runnerId = useId();
  const [selection, setSelection] = useState<string | null>(null);
  const runners = useQuery({
    queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
    queryFn: adminPluginDeploymentsApi.getStatus,
    retry: false,
  });
  if (runners.isPending) {
    return <span className="text-muted-foreground">正在检查通道 Runner…</span>;
  }
  if (runners.isError) {
    return (
      <p role="alert" className="m-0 text-status-danger">
        无法加载通道 Runner，请刷新重试。{runners.error.message}
      </p>
    );
  }
  const nodes: (PluginDeployerNodeOut & { supports_data_channels?: boolean })[] =
    runners.data.nodes ?? [];
  const capable = nodes.filter(
    (node) => node.online && !node.requires_inspection && node.supports_data_channels,
  );
  if (!capable.length) {
    return (
      <p className="m-0 text-status-caution">
        没有可用的通道 Runner。请启动支持数据通道的 Runner，完成检查后刷新。
      </p>
    );
  }
  const selected =
    capable.length === 1 ? capable[0] : capable.find((node) => node.deployment === selection);
  return (
    <>
      {capable.length > 1 ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={runnerId} className="font-medium text-foreground">
            通道 Runner
          </label>
          <Select
            id={runnerId}
            label="通道 Runner"
            placeholder="选择 Runner"
            className="w-full"
            disabled={disabled || runners.isFetching}
            items={capable.map((node) => ({ value: node.deployment, label: node.deployment }))}
            value={selected?.deployment ?? null}
            onValueChange={setSelection}
          />
        </div>
      ) : (
        <span className="text-muted-foreground">通道 Runner：{selected?.deployment}</span>
      )}
      {selected && (
        <DataChannelForm
          key={`${selected.deployment}:${selected.runner_id}`}
          defaultPort={defaultPort}
          disabled={disabled || runners.isFetching}
          onAuthorize={(payload) => onAuthorize({ ...payload, deployment: selected.deployment })}
        />
      )}
    </>
  );
}

export function TrainingNodeChannel({ nodeId }: { nodeId: string }) {
  const client = useQueryClient();
  const queryKey = ["admin", "training", "nodes", nodeId, "data-channel"];
  const [busy, setBusy] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = useQuery<TrainingChannelView>({
    queryKey,
    queryFn: ({ signal }) => adminTrainingNodesApi.getChannel(nodeId, signal),
    enabled: !busy,
    retry: false,
    gcTime: 0,
    staleTime: 2000,
    refetchInterval: ({ state: { data } }) => {
      const state = channelState(data);
      if (state === "authorized" || state === "connecting") return 2000;
      return state === "connected" ? 15000 : false;
    },
  });
  const channel = status.data?.channel;
  const state = channelState(status.data);
  const waiting = state === "authorized" || state === "connecting";
  const active = waiting || state === "connected";
  const showForm = configuring && !active && !status.isError;

  const changeChannel = async (request: Promise<TrainingDataChannelOut>) => {
    setBusy(true);
    setError(null);
    void client.cancelQueries({ queryKey });
    try {
      const updated = await request;
      client.setQueryData<TrainingChannelView>(queryKey, (current) =>
        current ? { channel: updated } : undefined,
      );
      setConfiguring(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作训练数据通道失败，请刷新后重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={`${nodeId} 训练数据通道`} className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">训练数据通道</span>
        <span aria-live="polite">
          {status.isPending ? (
            "正在检查通道…"
          ) : status.error ? (
            "通道状态待确认"
          ) : (
            <Badge variant={state === "connected" ? "success" : waiting ? "ai" : "outline"}>
              {state ? CHANNEL_LABELS[state] : "未授权"}
            </Badge>
          )}
        </span>
        {channel?.remote_bind_port && (
          <span className="text-muted-foreground tabular-nums">
            远端端口：{channel.remote_bind_port}
          </span>
        )}
        {channel?.expires_at && (
          <span className="text-muted-foreground tabular-nums">
            授权期限：{new Date(channel.expires_at).toLocaleString("zh-CN", { hour12: false })}
          </span>
        )}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy || status.isFetching}
          onClick={() => {
            setError(null);
            void status.refetch();
            if (showForm)
              void client.refetchQueries({
                queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
                type: "active",
              });
          }}
        >
          <RefreshCw size={12} />
          刷新通道状态
        </Button>
        {active ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void changeChannel(adminTrainingNodesApi.disconnectChannel(nodeId))}
          >
            <Link2Off size={12} />
            断开训练数据通道
          </Button>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy || !status.isSuccess}
            aria-expanded={showForm}
            onClick={() => setConfiguring(!showForm)}
          >
            {showForm ? "收起通道配置" : "配置训练数据通道"}
          </Button>
        )}
      </div>
      {status.error ? (
        <p role="alert" className="m-0 text-status-danger">
          无法确认训练通道状态，请刷新重试。{status.error.message}
        </p>
      ) : (
        status.data?.detail &&
        !waiting && <p className="m-0 text-muted-foreground">{status.data.detail}</p>
      )}
      {channel?.disconnect_reason && !active && (
        <p className="m-0 text-status-caution">断开原因：{channel.disconnect_reason}</p>
      )}
      {error && (
        <p role="alert" className="m-0 text-status-danger">
          {error}
        </p>
      )}
      {showForm && (
        <TrainingChannelAuthorization
          defaultPort={channel?.remote_bind_port ?? 19444}
          disabled={busy || status.isFetching}
          onAuthorize={(payload) =>
            void changeChannel(adminTrainingNodesApi.authorizeChannel(nodeId, payload))
          }
        />
      )}
    </section>
  );
}
