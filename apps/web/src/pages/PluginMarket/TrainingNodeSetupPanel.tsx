import { ChevronDown, ChevronRight, Server, Trash2 } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";

import type { PluginDeployerNodeOut } from "@/api/adminPluginDeployments";
import {
  adminTrainingNodesApi,
  type TrainingNodeOut,
  type TrainingNodeProvisionOut,
} from "@/api/adminTrainingNodes";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";

export interface TrainingNodeSetupPanelProps {
  selectedDeployerNode: PluginDeployerNodeOut | null;
}

export function TrainingNodeSetupPanel({
  selectedDeployerNode,
}: TrainingNodeSetupPanelProps): ReactNode {
  const idPrefix = useId();
  const [expanded, setExpanded] = useState(false);
  const [nodes, setNodes] = useState<TrainingNodeOut[]>([]);
  const [loading, setLoading] = useState(false);
  const [nodeId, setNodeId] = useState("");
  const [host, setHost] = useState("");
  const [installMode, setInstallMode] = useState<"local" | "ssh" | "manual">("local");
  const [apiBaseUrl, setApiBaseUrl] = useState(() =>
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8000",
  );
  const [provisioning, setProvisioning] = useState(false);
  const [result, setResult] = useState<TrainingNodeProvisionOut | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadNodes = async () => {
    setLoading(true);
    try {
      const list = await adminTrainingNodesApi.listNodes();
      setNodes(list);
      if (list.length === 0) setExpanded(true);
    } catch {
      setNodes([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadNodes();
  }, []);

  useEffect(() => {
    if (!selectedDeployerNode) return;
    if (!nodeId) setNodeId(selectedDeployerNode.deployment);
    if (!host) setHost(selectedDeployerNode.endpoint_host || "127.0.0.1");
  }, [selectedDeployerNode, nodeId, host]);

  const handleProvision = async () => {
    setErrorMsg(null);
    setProvisioning(true);
    try {
      const res = await adminTrainingNodesApi.provisionNode({
        node_id: nodeId.trim() || "local",
        host: host.trim() || "127.0.0.1",
        install_mode: installMode,
        api_base_url: apiBaseUrl.trim(),
        gpus:
          installMode === "local" && selectedDeployerNode
            ? selectedDeployerNode.available_gpus.map((g) => ({
                physical_gpu_uuid: g.physical_gpu_uuid,
                name: g.name ?? null,
              }))
            : [],
      });
      setResult(res);
      await loadNodes();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "配置训练节点失败。");
    } finally {
      setProvisioning(false);
    }
  };

  const handleRevoke = async (targetNodeId: string) => {
    setErrorMsg(null);
    try {
      await adminTrainingNodesApi.revokeNode(targetNodeId);
      await loadNodes();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "撤销训练节点授权失败。");
    }
  };

  const activeNodes = nodes.filter((n) => !n.revoked);
  const nodeIdInput = `${idPrefix}-node-id`;
  const hostInput = `${idPrefix}-host`;
  const apiUrlInput = `${idPrefix}-api-url`;

  return (
    <div className="flex flex-col gap-2.5 border-y border-border py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          <Server size={14} className="text-muted-foreground" />
          <span className="font-medium text-foreground">训练节点与槽位监督器</span>
          <Badge variant={activeNodes.length > 0 ? "success" : "warning"}>
            {activeNodes.length > 0 ? `已就绪 ${activeNodes.length} 个节点` : "首次使用需配置节点"}
          </Badge>
        </div>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex items-center gap-1 text-xs font-medium text-foreground hover:underline"
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>{expanded ? "收起节点配置" : "配置或复用训练节点"}</span>
        </button>
      </div>

      {expanded && (
        <div className="flex flex-col gap-3">
          {loading ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>正在加载训练节点…</span>
            </div>
          ) : activeNodes.length > 0 ? (
            <div className="flex flex-col gap-1.5 text-xs">
              {activeNodes.map((item) => {
                const trainingSlots = item.slots.filter(
                  (s) => s.purpose === "training" && !s.revoked,
                );
                return (
                  <div
                    key={item.node_id}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 py-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-medium text-foreground">{item.node_id}</span>
                      <span className="font-mono text-muted-foreground">{item.host}</span>
                      <Badge variant="outline">{trainingSlots.length} 训练槽</Badge>
                      <Badge variant="outline">唯一 CPU 预览</Badge>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => void handleRevoke(item.node_id)}
                    >
                      <Trash2 size={12} />
                      撤权
                    </Button>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">
              首次安装训练器时配置训练节点监督器，后续训练器直接复用该节点。租约签发密钥保留在平台，每槽独立状态目录与独立凭据。
            </p>
          )}

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <label htmlFor={nodeIdInput} className="text-xs font-medium text-foreground">
                训练节点标识
              </label>
              <Input
                id={nodeIdInput}
                value={nodeId}
                onChange={(e) => setNodeId(e.target.value)}
                placeholder="gpu-node-1"
                className="font-mono"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={hostInput} className="text-xs font-medium text-foreground">
                目标主机地址
              </label>
              <Input
                id={hostInput}
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="192.168.1.50"
                className="font-mono"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">配置方式</span>
              <Select
                label="配置方式"
                className="w-full"
                value={installMode}
                onValueChange={(next) =>
                  setInstallMode(next === "ssh" || next === "manual" ? next : "local")
                }
                items={[
                  { value: "local", label: "本机自动配置" },
                  { value: "ssh", label: "SSH 节点配置" },
                  { value: "manual", label: "手动一次性安装命令" },
                ]}
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor={apiUrlInput} className="text-xs font-medium text-foreground">
              训练节点访问平台 API 地址
            </label>
            <Input
              id={apiUrlInput}
              value={apiBaseUrl}
              onChange={(e) => setApiBaseUrl(e.target.value)}
              placeholder="http://192.168.1.10:8000"
              className="font-mono"
            />
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={provisioning || !nodeId.trim() || !host.trim()}
              onClick={() => void handleProvision()}
            >
              {provisioning && <Spinner className="size-3.5" />}
              {provisioning ? "配置中…" : "配置 / 复用训练节点"}
            </Button>
            {result && (
              <span className="text-xs text-status-positive">
                {result.reused_existing
                  ? `已复用训练节点 ${result.node.node_id}（未重复新增同槽监督器）`
                  : `已为 ${result.node.node_id} 签发 ${result.newly_issued_slots} 个槽位受限凭据`}
              </span>
            )}
          </div>

          {result && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">
                  一次性节点安装命令（不含租约签发密钥，无 Docker 桥接容器）
                </span>
                <CopyValueButton value={result.manual_setup_command} label="复制节点安装命令" />
              </div>
              <pre className="m-0 max-h-40 overflow-auto rounded-md bg-muted/50 px-(--sc-pad-box-x) py-(--sc-pad-box-y) font-mono text-xs text-foreground">
                {result.manual_setup_command}
              </pre>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
            >
              {errorMsg}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
