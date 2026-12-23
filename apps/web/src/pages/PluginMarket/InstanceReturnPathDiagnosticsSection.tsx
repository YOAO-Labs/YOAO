import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Network, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import {
  adminInferenceDataChannelsApi,
  INFERENCE_DATA_CHANNELS_QUERY_KEY_PREFIX,
  inferenceDataChannelDetailQueryKey,
  type InferenceDataChannelState,
  type InferenceDataChannelStatusOut,
} from "@/api/adminInferenceDataChannels";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils";

export interface InstanceReturnPathDiagnosticsSectionProps {
  registryId: string;
  defaultExpanded?: boolean;
  className?: string;
}

const STATUS_META: Record<
  InferenceDataChannelState,
  {
    label: string;
    variant: "default" | "success" | "warning" | "danger" | "ai" | "outline";
  }
> = {
  colocated: { label: "正常", variant: "success" },
  bidirectional: { label: "正常", variant: "success" },
  channel_connected: { label: "正常", variant: "success" },
  channel_connecting: { label: "建立中", variant: "ai" },
  channel_authorized: { label: "建立中", variant: "ai" },
  channel_ready: { label: "建立中", variant: "ai" },
  channel_disconnected: { label: "已断开", variant: "warning" },
  channel_expired: { label: "已过期", variant: "warning" },
  channel_revoked: { label: "已撤销", variant: "danger" },
  return_unreachable: { label: "不可达", variant: "danger" },
};

function effectiveChannelState(item: InferenceDataChannelStatusOut): InferenceDataChannelState {
  return item.channel_state ? `channel_${item.channel_state}` : item.connection_state;
}

function isWaitingState(state: InferenceDataChannelState): boolean {
  return (
    state === "channel_authorized" || state === "channel_connecting" || state === "channel_ready"
  );
}

function formatCurrentRoute(item: InferenceDataChannelStatusOut): string {
  const mode = item.reachability.model_to_input_mode;
  if (mode === "colocated" || item.connection_state === "colocated") {
    return "同机直读";
  }
  if (mode === "direct_url") {
    return "消费端直连预签名";
  }
  if (mode === "ssh_data_channel" || item.connection_state === "channel_connected") {
    return item.remote_bind_port
      ? `已自动建立受限反向通道 (127.0.0.1:${item.remote_bind_port})`
      : "已自动建立受限反向通道";
  }
  return "不可达";
}

export function InstanceReturnPathDiagnosticsSection({
  registryId,
  defaultExpanded = false,
  className,
}: InstanceReturnPathDiagnosticsSectionProps): ReactNode {
  const normalizedId = registryId.trim();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [probing, setProbing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const activeScopeRef = useRef(normalizedId);
  const activeSeqRef = useRef(0);

  useEffect(() => {
    activeScopeRef.current = normalizedId;
    activeSeqRef.current += 1;
    setExpanded(defaultExpanded);
    setProbing(false);
    setActionError(null);
  }, [normalizedId, defaultExpanded]);

  const queryKey = inferenceDataChannelDetailQueryKey(normalizedId);
  const statusQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) => adminInferenceDataChannelsApi.getChannel(normalizedId, signal),
    enabled: Boolean(normalizedId) && expanded && !probing,
    retry: false,
    gcTime: 0,
    staleTime: 2000,
    refetchInterval: ({ state: { data } }) => {
      if (!expanded || probing || !data) return false;
      const state = effectiveChannelState(data);
      if (isWaitingState(state)) return 2000;
      return state === "channel_connected" ? 15000 : false;
    },
  });

  if (!normalizedId) return null;

  const item = statusQuery.data?.registry_id === normalizedId ? statusQuery.data : null;
  const state = item ? effectiveChannelState(item) : null;
  const statusMeta = state ? STATUS_META[state] : null;
  const routeLabel = item ? formatCurrentRoute(item) : null;

  const handleProbeAndRecover = async () => {
    const seq = ++activeSeqRef.current;
    const expectedScope = activeScopeRef.current;
    setProbing(true);
    setActionError(null);
    void queryClient.cancelQueries({ queryKey: INFERENCE_DATA_CHANNELS_QUERY_KEY_PREFIX });
    try {
      const updated = await adminInferenceDataChannelsApi.probeChannel(normalizedId);
      queryClient.setQueryData<InferenceDataChannelStatusOut>(
        inferenceDataChannelDetailQueryKey(updated.registry_id),
        updated,
      );
    } catch (error) {
      if (activeScopeRef.current === expectedScope && activeSeqRef.current === seq) {
        setActionError(
          error instanceof Error
            ? `重新探测与自动恢复失败：${error.message}`
            : "重新探测与自动恢复失败，请检查远端节点配对与网络连通性。",
        );
      }
    } finally {
      if (activeScopeRef.current === expectedScope && activeSeqRef.current === seq) {
        setProbing(false);
      }
    }
  };

  return (
    <section
      aria-label="样本回程诊断"
      className={cn("flex flex-col gap-2 border-t border-border pt-3", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Network size={14} className="text-muted-foreground" />
          <h4 className="m-0 text-sm font-medium text-foreground">样本回程诊断</h4>
        </div>
        <div className="flex items-center gap-2">
          {expanded && (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={probing || statusQuery.isPending}
              onClick={() => void handleProbeAndRecover()}
            >
              {probing ? <Spinner className="size-3" /> : <RefreshCw size={12} />}
              {probing ? "探测恢复中…" : "重新探测与自动恢复"}
            </Button>
          )}
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 text-xs font-medium text-foreground hover:underline"
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>{expanded ? "收起回程诊断" : "查看回程诊断"}</span>
          </button>
        </div>
      </div>

      {expanded && (
        <div className="flex flex-col gap-2">
          {statusQuery.error && (
            <p role="alert" className="m-0 text-xs text-status-danger">
              无法读取样本回程状态：{statusQuery.error.message}
            </p>
          )}
          {actionError && (
            <p role="alert" className="m-0 text-xs text-status-danger">
              {actionError}
            </p>
          )}
          {statusQuery.isPending ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>正在检查样本回程状态…</span>
            </div>
          ) : item && statusMeta && routeLabel ? (
            <div className="flex flex-col gap-2">
              <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-2">
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">目标机器</dt>
                  <dd className="m-0 flex flex-wrap items-center gap-1.5 text-foreground">
                    <span className="font-medium">{item.name}</span>
                    <span className="break-all font-mono text-muted-foreground">
                      {item.endpoint_url}
                    </span>
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">传输范围</dt>
                  <dd className="m-0 text-foreground">仅本次任务所需单对象只读样本</dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">当前路径</dt>
                  <dd className="m-0 text-foreground">{routeLabel}</dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">状态</dt>
                  <dd className="m-0 flex flex-wrap items-center gap-1.5" aria-live="polite">
                    <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                    <span className="text-muted-foreground">
                      {item.reachability.model_to_input_detail}
                    </span>
                  </dd>
                </div>
              </dl>

              {item.disconnect_reason && state !== "channel_connected" && (
                <p className="m-0 text-xs text-status-caution">
                  断开原因：{item.disconnect_reason}
                </p>
              )}

              {state && !isWaitingState(state) && item.reachability.actionable_guidance && (
                <div className="rounded-md bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution">
                  {item.reachability.actionable_guidance}
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
