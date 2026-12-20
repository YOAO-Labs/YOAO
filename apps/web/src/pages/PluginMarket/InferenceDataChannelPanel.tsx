import { ChevronDown, ChevronRight, Link2Off, Network, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useId, useState, type ReactNode } from "react";

import {
  adminInferenceDataChannelsApi,
  type InferenceDataChannelState,
  type InferenceDataChannelStatusOut,
} from "@/api/adminInferenceDataChannels";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";

export interface InferenceDataChannelPanelProps {
  remoteOnly?: boolean;
}

type ChannelTtlChoice = "1800" | "3600" | "14400";

const CHANNEL_STATE_META: Record<
  InferenceDataChannelState,
  {
    label: string;
    variant: "default" | "success" | "warning" | "danger" | "ai" | "outline";
  }
> = {
  colocated: { label: "本机直连", variant: "outline" },
  bidirectional: { label: "双向可达", variant: "success" },
  channel_connected: { label: "受限通道已连接", variant: "success" },
  channel_connecting: { label: "受限通道连接中", variant: "ai" },
  channel_authorized: { label: "已授权待建立通道", variant: "ai" },
  channel_ready: { label: "受限通道已授权", variant: "ai" },
  channel_disconnected: { label: "通道已断开", variant: "warning" },
  channel_expired: { label: "通道授权已过期", variant: "warning" },
  channel_revoked: { label: "通道已撤销", variant: "danger" },
  return_unreachable: { label: "无输入回程", variant: "danger" },
};

const TTL_ITEMS: { value: ChannelTtlChoice; label: string }[] = [
  { value: "1800", label: "30 分钟" },
  { value: "3600", label: "1 小时" },
  { value: "14400", label: "4 小时" },
];

const TTL_HINTS: Record<ChannelTtlChoice, string> = {
  "1800": "适合单批试跑或临时验证，到期后自动失效并拒绝新读取。",
  "3600": "默认授权时长，仅放行已绑定项目、作业、版本与摘要的指定输入。",
  "14400": "适合较长批量预标注作业，期间可随时手动断开并立即撤销全部授权。",
};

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
  const [channels, setChannels] = useState<InferenceDataChannelStatusOut[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [configuringId, setConfiguringId] = useState<string | null>(null);
  const [storageHostDraft, setStorageHostDraft] = useState("");
  const [remotePortDraft, setRemotePortDraft] = useState("18940");
  const [ttlChoice, setTtlChoice] = useState<ChannelTtlChoice>("3600");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadChannels = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await adminInferenceDataChannelsApi.listChannels(remoteOnly);
      setChannels(res.items);
    } catch {
      setErrorMsg("无法加载远端推理数据通道状态。");
    } finally {
      setLoading(false);
    }
  }, [remoteOnly]);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  const replaceItem = (updated: InferenceDataChannelStatusOut) => {
    setChannels((prev) =>
      prev.map((item) => (item.registry_id === updated.registry_id ? updated : item)),
    );
  };

  const handleProbe = async (registryId: string) => {
    setBusyId(registryId);
    setErrorMsg(null);
    try {
      const updated = await adminInferenceDataChannelsApi.probeChannel(registryId);
      replaceItem(updated);
    } catch {
      setErrorMsg("连通性探测失败，请检查推理服务与网络配置。");
    } finally {
      setBusyId(null);
    }
  };

  const handleDisconnect = async (registryId: string) => {
    setBusyId(registryId);
    setErrorMsg(null);
    try {
      const updated = await adminInferenceDataChannelsApi.disconnectChannel(registryId);
      replaceItem(updated);
    } catch {
      setErrorMsg("断开受限数据通道失败。");
    } finally {
      setBusyId(null);
    }
  };

  const openConfigure = (item: InferenceDataChannelStatusOut) => {
    if (configuringId === item.registry_id) {
      setConfiguringId(null);
      return;
    }
    setConfiguringId(item.registry_id);
    setStorageHostDraft(item.target_storage_host ?? "");
    setRemotePortDraft(String(item.remote_bind_port ?? 18940));
  };

  const handleSaveStorageHost = async (registryId: string) => {
    setBusyId(registryId);
    setErrorMsg(null);
    try {
      const updated = await adminInferenceDataChannelsApi.configureStorageHost(
        registryId,
        storageHostDraft.trim() || null,
      );
      replaceItem(updated);
    } catch {
      setErrorMsg("保存目标可达存储地址失败，请使用非回环、非容器域名的 host:port。");
    } finally {
      setBusyId(null);
    }
  };

  const handleAuthorizeChannel = async (registryId: string) => {
    const portNum = Number.parseInt(remotePortDraft, 10);
    if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
      setErrorMsg("受限转发端口必须是 1024..65535 的整数。");
      return;
    }
    setBusyId(registryId);
    setErrorMsg(null);
    try {
      const updated = await adminInferenceDataChannelsApi.authorizeChannel(registryId, {
        remote_bind_port: portNum,
        ttl_seconds: Number.parseInt(ttlChoice, 10),
      });
      replaceItem(updated);
    } catch {
      setErrorMsg("授权受限数据通道失败。");
    } finally {
      setBusyId(null);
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
            安装 SSH 用完即断；输入读取按需验证双向可达或受限转发
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={loading}
            onClick={() => void loadChannels()}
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

      {errorMsg && (
        <div
          role="alert"
          className="rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          {errorMsg}
        </div>
      )}

      {expanded && (
        <div className="flex flex-col gap-2">
          {loading ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>正在检查远端推理数据通道…</span>
            </div>
          ) : channels.length === 0 ? (
            <p className="m-0 text-xs text-muted-foreground">
              当前没有已登记的远端推理实例。登记外部或 SSH
              部署的远端推理服务后，可在此分别检查服务连通性与输入回程路径。
            </p>
          ) : (
            <div className="flex flex-col divide-y divide-border/60">
              {channels.map((item) => {
                const stateMeta = CHANNEL_STATE_META[item.connection_state];
                const isBusy = busyId === item.registry_id;
                const isConfiguring = configuringId === item.registry_id;
                const canDisconnect =
                  item.connection_state === "channel_connected" ||
                  item.connection_state === "channel_ready";
                const storageInputId = `${idPrefix}-storage-${item.registry_id}`;
                const storageHintId = `${idPrefix}-storage-hint-${item.registry_id}`;
                const portInputId = `${idPrefix}-port-${item.registry_id}`;
                const portHintId = `${idPrefix}-port-hint-${item.registry_id}`;
                const ttlSelectId = `${idPrefix}-ttl-select-${item.registry_id}`;
                const ttlHintId = `${idPrefix}-ttl-hint-${item.registry_id}`;

                return (
                  <div key={item.registry_id} className="flex flex-col gap-2 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">{item.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {item.endpoint_url}
                        </span>
                        <Badge variant={stateMeta.variant}>{stateMeta.label}</Badge>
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
                          onClick={() => void handleProbe(item.registry_id)}
                        >
                          <RefreshCw size={12} />
                          分开探测路径
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => openConfigure(item)}
                        >
                          <ShieldCheck size={12} />
                          {isConfiguring ? "收起配置" : "配置回程或授权通道"}
                        </Button>
                        {canDisconnect && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => void handleDisconnect(item.registry_id)}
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
                      </span>
                      <span>
                        模型 → 输入：
                        <strong
                          className={
                            item.reachability.model_to_input_ok
                              ? "font-medium text-status-positive"
                              : "font-medium text-status-caution"
                          }
                        >
                          {item.reachability.model_to_input_ok ? "已就绪" : "未就绪"}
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
                          <span className="font-mono">127.0.0.1:{item.remote_bind_port}</span>
                        </span>
                      )}
                    </div>

                    {item.reachability.actionable_guidance && (
                      <div className="rounded-md bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution">
                        {item.reachability.actionable_guidance}
                      </div>
                    )}

                    {isConfiguring && (
                      <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-3">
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
                              onClick={() => void handleSaveStorageHost(item.registry_id)}
                            >
                              保存可达地址
                            </Button>
                          </div>
                        </div>

                        <div className="flex flex-col gap-1">
                          <label
                            htmlFor={portInputId}
                            className="text-xs font-medium text-foreground"
                          >
                            受限转发端口
                          </label>
                          <Input
                            id={portInputId}
                            aria-describedby={portHintId}
                            value={remotePortDraft}
                            onChange={(e) => setRemotePortDraft(e.target.value)}
                            placeholder="18940"
                            className="font-mono"
                          />
                          <p id={portHintId} className="m-0 text-xs text-muted-foreground">
                            仅绑定远端 127.0.0.1，不暴露完整 API、对象存储、数据库或宿主目录。
                          </p>
                        </div>

                        <div className="flex flex-col gap-1">
                          <label
                            htmlFor={ttlSelectId}
                            className="text-xs font-medium text-foreground"
                          >
                            数据通道授权期限
                          </label>
                          <Select<ChannelTtlChoice>
                            id={ttlSelectId}
                            label="数据通道授权期限"
                            aria-describedby={ttlHintId}
                            items={TTL_ITEMS}
                            value={ttlChoice}
                            onValueChange={setTtlChoice}
                          />
                          <p id={ttlHintId} className="m-0 text-xs text-muted-foreground">
                            {TTL_HINTS[ttlChoice]}
                          </p>
                          <div>
                            <Button
                              type="button"
                              size="xs"
                              disabled={isBusy}
                              onClick={() => void handleAuthorizeChannel(item.registry_id)}
                            >
                              授权受限数据通道
                            </Button>
                          </div>
                        </div>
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
