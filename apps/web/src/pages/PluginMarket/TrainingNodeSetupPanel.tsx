import { ChevronDown, ChevronRight, RefreshCw, Server, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

import type { PluginDeployerNodeOut } from "@/api/adminPluginDeployments";
import {
  adminTrainingNodesApi,
  type TrainingNodeLifecycleState,
  type TrainingNodeOut,
  type TrainingNodeProvisionOut,
  type TrainingNodeSlotOut,
} from "@/api/adminTrainingNodes";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { TrainingNodeChannel } from "./TrainingNodeSetupPanelChannel";

export interface TrainingNodeSetupPanelProps {
  selectedDeployerNode: PluginDeployerNodeOut | null;
  externalNodes?: TrainingNodeOut[];
  externalLoading?: boolean;
  onNodesChange?: (nodes: TrainingNodeOut[]) => void;
}

function isSlotOnline(slot: TrainingNodeSlotOut): boolean {
  return (
    !slot.revoked &&
    (Boolean(slot.online) ||
      slot.lifecycle_state === "online" ||
      slot.lifecycle_state === "claimable")
  );
}

function formatExecutionModeLabel(mode: string): string {
  if (mode === "container") return "容器";
  if (mode === "local_process") return "本机进程";
  return mode;
}

const LIFECYCLE_META: Record<
  TrainingNodeLifecycleState,
  {
    label: string;
    variant: "default" | "success" | "warning" | "danger" | "ai" | "outline";
  }
> = {
  registered: { label: "已登记", variant: "warning" },
  installed: { label: "已安装", variant: "outline" },
  online: { label: "已上线", variant: "ai" },
  claimable: { label: "可领取", variant: "success" },
  revoked: { label: "已撤权", variant: "danger" },
};

const INSTALL_MODE_HINTS: Record<"local" | "ssh" | "manual", string> = {
  local: "直接在本机安装并启动槽位训练监督器与单个 CPU 预览监督器，凭据写入私密 0600 文件。",
  ssh: "使用一次性 SSH 凭据安装并启动远端监督器，安装完成后立即断开且不留存连接凭据。",
  manual: "生成一次性安装命令，在目标机私密写入 0600 凭据文件并启动监督器服务。",
};

export function TrainingNodeSetupPanel({
  selectedDeployerNode,
  externalNodes,
  externalLoading,
  onNodesChange,
}: TrainingNodeSetupPanelProps): ReactNode {
  const idPrefix = useId();
  const [expanded, setExpanded] = useState(false);
  const [internalNodes, setInternalNodes] = useState<TrainingNodeOut[]>([]);
  const [internalLoading, setInternalLoading] = useState(false);
  const hasAutoExpandedRef = useRef(false);
  const onNodesChangeRef = useRef(onNodesChange);
  onNodesChangeRef.current = onNodesChange;
  const isControlled = externalNodes !== undefined;
  const nodes = isControlled ? externalNodes : internalNodes;
  const loading = isControlled ? Boolean(externalLoading) : internalLoading;
  const [nodeId, setNodeId] = useState("");
  const [host, setHost] = useState("");
  const [installMode, setInstallMode] = useState<"local" | "ssh" | "manual">("local");
  const [apiBaseUrl, setApiBaseUrl] = useState(() =>
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8000",
  );
  const [sshPort, setSshPort] = useState("22");
  const [sshUsername, setSshUsername] = useState("");
  const [sshFingerprint, setSshFingerprint] = useState("");
  const [sshAuthMethod, setSshAuthMethod] = useState<"password" | "private_key">("password");
  const [sshPassword, setSshPassword] = useState("");
  const [sshPrivateKey, setSshPrivateKey] = useState("");
  const [sshPassphrase, setSshPassphrase] = useState("");
  const [probingSsh, setProbingSsh] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const [result, setResult] = useState<TrainingNodeProvisionOut | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const clearEphemeralSshSecrets = () => {
    setSshPassword("");
    setSshPrivateKey("");
    setSshPassphrase("");
  };

  const loadNodes = useCallback(async () => {
    setInternalLoading(true);
    try {
      const list = await adminTrainingNodesApi.listNodes();
      setInternalNodes(list);
      onNodesChangeRef.current?.(list);
      if (list.length === 0) setExpanded(true);
    } catch {
      setInternalNodes([]);
      onNodesChangeRef.current?.([]);
    } finally {
      setInternalLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isControlled) return;
    void loadNodes();
  }, [isControlled, loadNodes]);

  useEffect(() => {
    if (!isControlled || externalLoading || hasAutoExpandedRef.current) return;
    hasAutoExpandedRef.current = true;
    if (externalNodes.length === 0) {
      setExpanded(true);
    }
  }, [isControlled, externalLoading, externalNodes]);

  useEffect(() => {
    if (!selectedDeployerNode) return;
    if (!nodeId) setNodeId(selectedDeployerNode.deployment);
    if (!host) setHost(selectedDeployerNode.endpoint_host || "127.0.0.1");
  }, [selectedDeployerNode, nodeId, host]);

  const handleProbeFingerprint = async () => {
    if (!host.trim()) return;
    setErrorMsg(null);
    setProbingSsh(true);
    try {
      const portNum = Number.parseInt(sshPort, 10) || 22;
      const probed = await adminTrainingNodesApi.probeSshFingerprint({
        host: host.trim(),
        port: portNum,
      });
      setSshFingerprint(probed.fingerprint);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "获取目标主机 SSH 指纹失败。");
    } finally {
      setProbingSsh(false);
    }
  };

  const handleProvision = async (opts?: { rePair?: boolean; targetNode?: TrainingNodeOut }) => {
    setErrorMsg(null);
    setProvisioning(true);
    const targetMode = opts?.targetNode ? opts.targetNode.install_mode : installMode;
    const targetNodeId = (opts?.targetNode ? opts.targetNode.node_id : nodeId).trim() || "local";
    const targetHost = (opts?.targetNode ? opts.targetNode.host : host).trim() || "127.0.0.1";
    const targetApiUrl = (opts?.targetNode ? opts.targetNode.api_base_url : apiBaseUrl).trim();

    try {
      const sshPayload =
        targetMode === "ssh"
          ? {
              port: Number.parseInt(sshPort, 10) || 22,
              username: sshUsername.trim(),
              expected_host_key_fingerprint: sshFingerprint.trim(),
              auth_method: sshAuthMethod,
              password: sshAuthMethod === "password" ? sshPassword : null,
              private_key: sshAuthMethod === "private_key" ? sshPrivateKey : null,
              passphrase: sshAuthMethod === "private_key" && sshPassphrase ? sshPassphrase : null,
            }
          : null;

      clearEphemeralSshSecrets();
      const res = await adminTrainingNodesApi.provisionNode({
        node_id: targetNodeId,
        host: targetHost,
        install_mode: targetMode,
        api_base_url: targetApiUrl,
        re_pair: Boolean(opts?.rePair),
        gpus:
          targetMode === "local" && selectedDeployerNode
            ? selectedDeployerNode.available_gpus.map((g) => ({
                physical_gpu_uuid: g.physical_gpu_uuid,
                name: g.name ?? null,
              }))
            : [],
        ssh: sshPayload,
      });
      setResult(res);
      await loadNodes();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "配置训练节点失败。");
      await loadNodes();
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
  const claimableCount = activeNodes.filter((n) => n.lifecycle_state === "claimable").length;

  const nodeIdInput = `${idPrefix}-node-id`;
  const hostInput = `${idPrefix}-host`;
  const apiUrlInput = `${idPrefix}-api-url`;
  const installModeSelectId = `${idPrefix}-install-mode`;
  const installModeHintId = `${idPrefix}-install-mode-hint`;
  const sshPortInput = `${idPrefix}-ssh-port`;
  const sshUserInput = `${idPrefix}-ssh-user`;
  const sshFpInput = `${idPrefix}-ssh-fp`;
  const sshAuthSelectId = `${idPrefix}-ssh-auth`;
  const sshAuthHintId = `${idPrefix}-ssh-auth-hint`;
  const sshPassInput = `${idPrefix}-ssh-pass`;
  const sshKeyInput = `${idPrefix}-ssh-key`;
  const sshKeyPassInput = `${idPrefix}-ssh-key-pass`;

  const sshReady =
    installMode !== "ssh" ||
    (Boolean(sshUsername.trim()) &&
      Boolean(sshFingerprint.trim()) &&
      (sshAuthMethod === "password" ? Boolean(sshPassword) : Boolean(sshPrivateKey.trim())));

  return (
    <div className="flex flex-col gap-2.5 border-y border-border py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          <Server size={14} className="text-muted-foreground" />
          <span className="font-medium text-foreground">训练节点与槽位监督器</span>
          <Badge
            variant={
              claimableCount > 0 ? "success" : activeNodes.length > 0 ? "outline" : "warning"
            }
          >
            {activeNodes.length > 0 ? (
              <span className="font-sans tabular-nums">
                {claimableCount > 0
                  ? `可领取 ${claimableCount} / ${activeNodes.length} 个节点`
                  : `已配置 ${activeNodes.length} 个节点`}
              </span>
            ) : (
              "首次使用需配置节点"
            )}
          </Badge>
        </div>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => {
            clearEphemeralSshSecrets();
            setExpanded((prev) => !prev);
          }}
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
                const previewSlot = item.slots.find((s) => s.purpose === "preview" && !s.revoked);
                const nodeState: TrainingNodeLifecycleState = item.lifecycle_state ?? "registered";
                const stateMeta = LIFECYCLE_META[nodeState];

                return (
                  <div
                    key={item.node_id}
                    className="flex flex-col gap-1.5 border-b border-border/60 py-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-medium text-foreground">
                          {item.node_id}
                        </span>
                        <span className="font-mono text-muted-foreground">
                          {item.ssh_target
                            ? `${item.ssh_target.username}@${item.host}:${item.ssh_target.port}`
                            : item.host}
                        </span>
                        <Badge variant={stateMeta.variant}>{stateMeta.label}</Badge>
                        {item.draining && <Badge variant="warning">排空中</Badge>}
                        <Badge variant="outline">
                          <span className="font-sans tabular-nums">
                            {trainingSlots.length} 训练槽
                          </span>
                        </Badge>
                        <Badge variant="outline">唯一 CPU 预览</Badge>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {item.install_mode !== "ssh" && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={provisioning}
                            onClick={() => void handleProvision({ rePair: true, targetNode: item })}
                          >
                            <RefreshCw size={12} />
                            重新配对
                          </Button>
                        )}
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
                    </div>
                    <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-2">
                        {trainingSlots.map((slot) => {
                          const slotState = LIFECYCLE_META[slot.lifecycle_state ?? "registered"];
                          const slotOnline = isSlotOnline(slot);
                          const modes = slotOnline ? (slot.execution_modes ?? []) : [];
                          const discovered = slotOnline
                            ? (slot.discovered_local_plugins ?? [])
                            : [];
                          return (
                            <span
                              key={slot.slot_id}
                              className="inline-flex flex-wrap items-center gap-1"
                            >
                              <span className="font-mono text-foreground">{slot.resource_id}</span>
                              <span>({slotState.label})</span>
                              {modes.map((mode) => (
                                <Badge key={mode} variant="outline">
                                  {formatExecutionModeLabel(mode)}
                                </Badge>
                              ))}
                              {discovered.length > 0 && (
                                <Badge variant="accent">
                                  <span className="font-sans tabular-nums">
                                    已发现 {discovered.length} 个本机包
                                  </span>
                                </Badge>
                              )}
                            </span>
                          );
                        })}
                        {previewSlot && (
                          <span className="inline-flex items-center gap-1">
                            <span className="font-mono">{previewSlot.resource_id}</span>
                            <span>
                              ({LIFECYCLE_META[previewSlot.lifecycle_state ?? "registered"].label})
                            </span>
                          </span>
                        )}
                      </div>
                      {trainingSlots
                        .filter(
                          (slot) =>
                            isSlotOnline(slot) && (slot.discovered_local_plugins?.length ?? 0) > 0,
                        )
                        .map((slot) => (
                          <div
                            key={`${slot.slot_id}-discovered`}
                            className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-2 text-xs text-muted-foreground"
                          >
                            <span className="font-mono">{slot.resource_id}:</span>
                            {(slot.discovered_local_plugins ?? []).map((plugin) => (
                              <span
                                key={`${plugin.plugin_id}:${plugin.package_digest}`}
                                className="inline-flex items-center gap-1"
                              >
                                <span className="font-mono text-foreground">
                                  {plugin.plugin_id}
                                </span>
                                {plugin.version && (
                                  <span className="font-mono">v{plugin.version}</span>
                                )}
                                <span className="font-mono">
                                  {plugin.package_digest.slice(0, 12)}
                                </span>
                              </span>
                            ))}
                          </div>
                        ))}
                    </div>
                    {item.last_install_error && (
                      <p className="m-0 text-xs text-status-danger">{item.last_install_error}</p>
                    )}
                    {item.ssh_target ? (
                      <TrainingNodeChannel nodeId={item.node_id} />
                    ) : item.install_mode === "ssh" ? (
                      <p className="m-0 text-xs text-status-caution">
                        未登记 SSH 目标，请重新配置此节点后再授权训练数据通道。
                      </p>
                    ) : null}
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
              <label htmlFor={installModeSelectId} className="text-xs font-medium text-foreground">
                配置方式
              </label>
              <Select
                id={installModeSelectId}
                label="配置方式"
                aria-describedby={installModeHintId}
                className="w-full"
                value={installMode}
                onValueChange={(next) => {
                  clearEphemeralSshSecrets();
                  setInstallMode(next === "ssh" || next === "manual" ? next : "local");
                }}
                items={[
                  { value: "local", label: "本机安装" },
                  { value: "ssh", label: "SSH 安装" },
                  { value: "manual", label: "手动命令" },
                ]}
              />
              <p id={installModeHintId} className="m-0 text-xs text-muted-foreground">
                {INSTALL_MODE_HINTS[installMode]}
              </p>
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

          {installMode === "ssh" && (
            <div className="flex flex-col gap-2.5 border-t border-border/60 pt-2.5">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor={sshPortInput} className="text-xs font-medium text-foreground">
                    SSH 端口
                  </label>
                  <Input
                    id={sshPortInput}
                    value={sshPort}
                    onChange={(e) => setSshPort(e.target.value)}
                    placeholder="22"
                    className="font-mono"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={sshUserInput} className="text-xs font-medium text-foreground">
                    SSH 用户名
                  </label>
                  <Input
                    id={sshUserInput}
                    value={sshUsername}
                    onChange={(e) => setSshUsername(e.target.value)}
                    placeholder="ubuntu"
                    className="font-mono"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={sshAuthSelectId} className="text-xs font-medium text-foreground">
                    SSH 认证方式
                  </label>
                  <Select
                    id={sshAuthSelectId}
                    label="SSH 认证方式"
                    aria-describedby={sshAuthHintId}
                    className="w-full"
                    value={sshAuthMethod}
                    onValueChange={(next) => {
                      clearEphemeralSshSecrets();
                      setSshAuthMethod(next === "private_key" ? "private_key" : "password");
                    }}
                    items={[
                      { value: "password", label: "密码" },
                      { value: "private_key", label: "私钥" },
                    ]}
                  />
                  <p id={sshAuthHintId} className="m-0 text-xs text-muted-foreground">
                    单次安装限时使用，不写入磁盘或浏览器存储。
                  </p>
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={sshFpInput} className="text-xs font-medium text-foreground">
                    目标主机 SSH 指纹
                  </label>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={probingSsh || !host.trim()}
                    onClick={() => void handleProbeFingerprint()}
                  >
                    {probingSsh && <Spinner className="size-3.5" />}
                    获取指纹
                  </Button>
                </div>
                <Input
                  id={sshFpInput}
                  value={sshFingerprint}
                  onChange={(e) => setSshFingerprint(e.target.value)}
                  placeholder="SHA256:..."
                  className="font-mono"
                />
              </div>

              {sshAuthMethod === "password" ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor={sshPassInput} className="text-xs font-medium text-foreground">
                    一次性 SSH 密码
                  </label>
                  <Input
                    id={sshPassInput}
                    type="password"
                    autoComplete="off"
                    value={sshPassword}
                    onChange={(e) => setSshPassword(e.target.value)}
                  />
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={sshKeyInput} className="text-xs font-medium text-foreground">
                      一次性 SSH 私钥
                    </label>
                    <Textarea
                      id={sshKeyInput}
                      autoComplete="off"
                      spellCheck={false}
                      data-agent-secret=""
                      value={sshPrivateKey}
                      onChange={(e) => setSshPrivateKey(e.target.value)}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={sshKeyPassInput}
                      className="text-xs font-medium text-foreground"
                    >
                      私钥口令（选填）
                    </label>
                    <Input
                      id={sshKeyPassInput}
                      type="password"
                      autoComplete="off"
                      value={sshPassphrase}
                      onChange={(e) => setSshPassphrase(e.target.value)}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={provisioning || !nodeId.trim() || !host.trim() || !sshReady}
              onClick={() => void handleProvision()}
            >
              {provisioning && <Spinner className="size-3.5" />}
              {provisioning ? "安装配置中…" : "配置 / 复用训练节点"}
            </Button>
            {result && (
              <span className="font-sans text-xs text-status-positive tabular-nums">
                {result.re_paired
                  ? `已完成节点 ${result.node.node_id} 排空重新配对（签发 ${result.newly_issued_slots} 个新槽位凭据）`
                  : result.reused_existing && result.newly_issued_slots === 0
                    ? `已复用训练节点 ${result.node.node_id}（未重复新增同槽监督器）`
                    : `已完成 ${result.node.node_id} 配置（签发 ${result.newly_issued_slots} 个槽位受限凭据）`}
              </span>
            )}
          </div>

          {result &&
            result.node.install_mode !== "manual" &&
            ((result.configured_units?.length ?? 0) > 0 ||
              (result.skipped_existing?.length ?? 0) > 0) && (
              <div className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">监督器服务状态</span>
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  {(result.configured_units ?? []).map((u) => (
                    <span key={u} className="inline-flex items-center gap-1">
                      <span className="font-mono text-foreground">{u}</span>
                      <span>(已安装启动)</span>
                    </span>
                  ))}
                  {(result.skipped_existing ?? []).map((u) => (
                    <span key={u} className="inline-flex items-center gap-1">
                      <span className="font-mono text-foreground">{u}</span>
                      <span>(已运行复用)</span>
                    </span>
                  ))}
                </div>
              </div>
            )}

          {result && result.node.install_mode === "manual" && result.manual_setup_command && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">
                  一次性节点安装命令（私密写入 0600 凭据文件，不含租约签发密钥，无 Docker 桥接容器）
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
