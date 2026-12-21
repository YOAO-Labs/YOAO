import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Link2Off, Network, RefreshCw, ShieldCheck } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import {
  adminInferenceDataChannelsApi,
  type InferenceDataChannelState,
  type InferenceDataChannelStatusOut,
} from "@/api/adminInferenceDataChannels";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { DataChannelForm } from "./DataChannelForm";

export interface InferenceDataChannelPanelProps {
  remoteOnly?: boolean;
}

const CHANNEL_STATE_META: Record<
  InferenceDataChannelState,
  {
    label: string;
    variant: "default" | "success" | "warning" | "danger" | "ai" | "outline";
  }
> = {
  colocated: { label: "本机直连", variant: "outline" },
  bidirectional: { label: "直连存储", variant: "outline" },
  channel_connected: { label: "受限通道已连接", variant: "success" },
  channel_connecting: { label: "连接中，等待输入回程验证", variant: "ai" },
  channel_authorized: { label: "已授权，等待建立通道", variant: "ai" },
  channel_ready: { label: "已授权，等待输入回程验证", variant: "ai" },
  channel_disconnected: { label: "通道已断开", variant: "warning" },
  channel_expired: { label: "通道授权已过期", variant: "warning" },
  channel_revoked: { label: "通道已撤销", variant: "danger" },
  return_unreachable: { label: "无输入回程", variant: "danger" },
};

function channelState(item: InferenceDataChannelStatusOut): InferenceDataChannelState {
  return item.channel_state ? `channel_${item.channel_state}` : item.connection_state;
}

function waitingForChannel(item: InferenceDataChannelStatusOut) {
  const state = channelState(item);
  return (
    state === "channel_authorized" || state === "channel_connecting" || state === "channel_ready"
  );
}

function formatTimestamp(iso?: string | null): string {
  if (!iso) return "未设置";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function InferenceDataChannelPanel({
  remoteOnly = true,
}: InferenceDataChannelPanelProps): ReactNode {
  const idPrefix = useId();
  const [expanded, setExpanded] = useState(true);
  const [isBusy, setBusy] = useState(false);
  const [configuringId, setConfiguringId] = useState<string | null>(null);
  const [storageHostDraft, setStorageHostDraft] = useState("");
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  const client = useQueryClient();
  const queryKey = ["admin", "inference-data-channels", remoteOnly];
  const status = useQuery({
    queryKey,
    queryFn: async ({ signal }) =>
      (await adminInferenceDataChannelsApi.listChannels(remoteOnly, signal)).items,
    enabled: expanded && !isBusy,
    retry: false,
    gcTime: 0,
    staleTime: 2000,
    refetchInterval: ({ state: { data } }) => {
      if (data?.some(waitingForChannel)) return 2000;
      return data?.some((item) => channelState(item) === "channel_connected") ? 15000 : false;
    },
  });

  const runAction = async (
    id: string,
    request: Promise<InferenceDataChannelStatusOut>,
    failure: string,
  ) => {
    setBusy(true);
    setActionError(null);
    void client.cancelQueries({ queryKey });
    try {
      const updated = await request;
      client.setQueryData<InferenceDataChannelStatusOut[]>(queryKey, (items) =>
        items?.map((item) => (item.registry_id === id ? updated : item)),
      );
    } catch (error) {
      setActionError({
        id,
        message: error instanceof Error ? `${failure} ${error.message}` : failure,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="远端推理数据通道"
      className="flex flex-col gap-3 border-b border-border py-(--sc-pad-panel)"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Network size={16} className="text-muted-foreground" />
          <h2 className="m-0 text-sm font-semibold text-foreground">远端推理数据通道</h2>
          <span className="text-xs text-muted-foreground">
            安装完成后 SSH 即断开。远端模型可直连存储，也可单独授权受限通道。
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={status.isFetching || isBusy}
            onClick={() => {
              setActionError(null);
              void status.refetch();
            }}
          >
            <RefreshCw size={12} />
            刷新
          </Button>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 text-xs font-medium text-foreground hover:underline"
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>{expanded ? "收起通道列表" : "查看通道状态"}</span>
          </button>
        </div>
      </div>

      {status.error && (
        <p role="alert" className="m-0 text-xs text-status-danger">
          无法确认远端推理数据通道状态，请刷新重试。{status.error.message}
        </p>
      )}

      {expanded && (
        <div className="flex flex-col gap-2">
          {status.isPending ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>正在检查远端推理数据通道…</span>
            </div>
          ) : !status.data ? null : status.data.length === 0 ? (
            <p className="m-0 text-xs text-muted-foreground">
              当前没有已登记的远端推理实例。登记外部或 SSH
              部署的远端推理服务后，可在此分别检查服务连通性与输入回程路径。
            </p>
          ) : (
            <div className="flex flex-col divide-y divide-border/60">
              {status.data.map((item) => {
                const state = channelState(item);
                const stateMeta = CHANNEL_STATE_META[state];
                const direct = item.reachability.model_to_input_mode === "direct_url";
                const route = CHANNEL_STATE_META[item.connection_state];
                const isConfiguring = configuringId === item.registry_id;
                const waiting = waitingForChannel(item);
                const canDisconnect = state === "channel_connected" || waiting;
                const storageInputId = `${idPrefix}-storage-${item.registry_id}`;
                const storageHintId = `${idPrefix}-storage-hint-${item.registry_id}`;

                return (
                  <div key={item.registry_id} className="flex flex-col gap-2 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">{item.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {item.endpoint_url}
                        </span>
                        {item.connection_state !== state && !status.error && (
                          <Badge variant={route.variant}>{route.label}</Badge>
                        )}
                        <span aria-live="polite">
                          {status.error ? (
                            <Badge variant="warning">通道状态待确认</Badge>
                          ) : (
                            <Badge variant={stateMeta.variant}>{stateMeta.label}</Badge>
                          )}
                        </span>
                        {item.active_input_grants > 0 && (
                          <Badge variant="outline">
                            <span className="font-sans tabular-nums">
                              {item.active_input_grants} 个有效输入授权
                            </span>
                          </Badge>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(
                              item.registry_id,
                              adminInferenceDataChannelsApi.probeChannel(item.registry_id),
                              "连通性探测失败，请检查推理服务与网络配置。",
                            )
                          }
                        >
                          <RefreshCw size={12} />
                          分开探测路径
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isBusy}
                          aria-expanded={isConfiguring}
                          onClick={() => {
                            setConfiguringId(isConfiguring ? null : item.registry_id);
                            setStorageHostDraft(item.target_storage_host ?? "");
                          }}
                        >
                          <ShieldCheck size={12} />
                          {isConfiguring
                            ? "收起配置"
                            : item.has_ssh_target && !canDisconnect
                              ? "配置回程或授权通道"
                              : "配置回程"}
                        </Button>
                        {canDisconnect && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() =>
                              void runAction(
                                item.registry_id,
                                adminInferenceDataChannelsApi.disconnectChannel(item.registry_id),
                                "断开受限数据通道失败。",
                              )
                            }
                          >
                            <Link2Off size={12} />
                            断开数据通道
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span>
                        平台 → 模型：
                        <strong
                          className={
                            item.reachability.platform_to_model_ok
                              ? "font-medium text-status-positive"
                              : "font-medium text-status-danger"
                          }
                        >
                          {item.reachability.platform_to_model_ok ? "可达" : "不可达"}
                        </strong>
                        {!item.reachability.platform_to_model_ok &&
                          `（${item.reachability.platform_to_model_detail}）`}
                      </span>
                      <span>
                        模型 → 输入：
                        <strong
                          className={
                            direct
                              ? "font-medium text-foreground"
                              : item.reachability.model_to_input_ok
                                ? "font-medium text-status-positive"
                                : "font-medium text-status-caution"
                          }
                        >
                          {direct
                            ? "已配置"
                            : item.reachability.model_to_input_ok
                              ? "已就绪"
                              : "未就绪"}
                        </strong>
                        （{item.reachability.model_to_input_detail}）
                      </span>
                      <span>
                        授权期限：
                        <span className="font-sans tabular-nums text-foreground">
                          {formatTimestamp(item.grant_expires_at)}
                        </span>
                      </span>
                      {item.remote_bind_port && (
                        <span>
                          远端受限端口：
                          <span className="font-mono">{item.remote_bind_port}</span>
                        </span>
                      )}
                    </div>

                    {actionError?.id === item.registry_id && (
                      <p role="alert" className="m-0 text-xs text-status-danger">
                        {actionError.message}
                      </p>
                    )}
                    {item.disconnect_reason && !canDisconnect && (
                      <p className="m-0 text-xs text-status-caution">
                        断开原因：{item.disconnect_reason}
                      </p>
                    )}
                    {!waiting && item.reachability.actionable_guidance && (
                      <div className="rounded-md bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution">
                        {item.reachability.actionable_guidance}
                      </div>
                    )}

                    {isConfiguring && (
                      <div className="grid grid-cols-1 gap-3 pt-1 md:grid-cols-3">
                        <div className="flex flex-col gap-1">
                          <label
                            htmlFor={storageInputId}
                            className="text-xs font-medium text-foreground"
                          >
                            目标可达存储地址
                          </label>
                          <Input
                            id={storageInputId}
                            aria-describedby={storageHintId}
                            value={storageHostDraft}
                            onChange={(e) => setStorageHostDraft(e.target.value)}
                            placeholder="192.168.1.10:9000"
                            className="font-mono"
                          />
                          <p id={storageHintId} className="m-0 text-xs text-muted-foreground">
                            双向可达时填写远端可直连的对象存储 host:port，不接受 127.0.0.1
                            或容器域名。
                          </p>
                          <div>
                            <Button
                              type="button"
                              size="xs"
                              disabled={isBusy}
                              onClick={() =>
                                void runAction(
                                  item.registry_id,
                                  adminInferenceDataChannelsApi.configureStorageHost(
                                    item.registry_id,
                                    storageHostDraft.trim() || null,
                                  ),
                                  "保存目标可达存储地址失败。",
                                )
                              }
                            >
                              保存可达地址
                            </Button>
                          </div>
                        </div>

                        {item.has_ssh_target && !canDisconnect ? (
                          <div className="md:col-span-2">
                            <DataChannelForm
                              key={item.installation_id}
                              defaultPort={item.remote_bind_port ?? 18940}
                              disabled={isBusy || status.isError}
                              onAuthorize={(payload) =>
                                void runAction(
                                  item.registry_id,
                                  adminInferenceDataChannelsApi.authorizeChannel(
                                    item.registry_id,
                                    payload,
                                  ),
                                  "授权受限数据通道失败。",
                                )
                              }
                            />
                          </div>
                        ) : !item.has_ssh_target ? (
                          <p className="m-0 text-xs text-muted-foreground md:col-span-2">
                            未登记 SSH 目标，无法授权受限数据通道。可配置直连回程，或通过 SSH
                            部署推理服务。
                          </p>
                        ) : null}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
