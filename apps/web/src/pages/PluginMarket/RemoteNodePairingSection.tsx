import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, KeyRound, Plus, RefreshCw, ShieldCheck, Unlink } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import {
  ADMIN_REMOTE_NODES_QUERY_KEY_PREFIX,
  adminRemoteNodesApi,
  adminRemoteNodesListQueryKey,
  type PairRemoteComputeNodeIn,
  type RemoteBootstrapAuthMethod,
  type RemoteComputeNodeOut,
  type RemoteComputeNodeStatus,
  type RemoteNodeFingerprintProbeOut,
  type UnpairRemoteComputeNodeOut,
} from "@/api/adminRemoteNodes";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { cn } from "@/lib/utils";

export interface RemoteNodePairingSectionProps {
  selectedNodeId: string | null;
  onSelectNode: (node: RemoteComputeNodeOut | null) => void;
  disabled?: boolean;
  className?: string;
}

const NODE_STATUS_META: Record<
  RemoteComputeNodeStatus,
  {
    label: string;
    variant: "default" | "success" | "warning" | "danger" | "ai" | "outline";
  }
> = {
  paired: { label: "已配对", variant: "success" },
  fingerprint_mismatch: { label: "指纹变化，已暂停", variant: "danger" },
  pending_pair: { label: "待确认配对", variant: "ai" },
  revoked_local: { label: "远端待清理", variant: "warning" },
  cleanup_pending: { label: "远端待清理", variant: "warning" },
  unpaired: { label: "已解绑", variant: "default" },
};

const BOOTSTRAP_AUTH_ITEMS: Array<{ value: RemoteBootstrapAuthMethod; label: string }> = [
  { value: "password", label: "一次性引导密码" },
  { value: "private_key", label: "一次性引导私钥" },
  { value: "manual_command", label: "单行配对命令（免提交凭据）" },
];

const BOOTSTRAP_AUTH_HINTS: Record<RemoteBootstrapAuthMethod, string> = {
  password: "仅本次配对内存写入平台专用公钥后立即清除，后续部署、更新与运维不再要求输入密码。",
  private_key: "仅本次配对内存写入平台专用公钥后立即清除，不写入磁盘、日志或浏览器存储。",
  manual_command: "无需在浏览器提交任何密码或私钥，由平台生成单行命令供您在远端主机执行后确认。",
};

function needsRemoteCleanup(node: RemoteComputeNodeOut): boolean {
  return (
    node.status === "revoked_local" ||
    node.status === "cleanup_pending" ||
    node.remote_cleanup_status === "pending" ||
    node.remote_cleanup_status === "failed"
  );
}

export function RemoteNodePairingSection({
  selectedNodeId,
  onSelectNode,
  disabled = false,
  className,
}: RemoteNodePairingSectionProps): ReactNode {
  const idPrefix = useId();
  const queryClient = useQueryClient();

  const nodesQuery = useQuery({
    queryKey: adminRemoteNodesListQueryKey(false),
    queryFn: ({ signal }) => adminRemoteNodesApi.listNodes(false, signal),
    staleTime: 15_000,
    retry: false,
  });

  const nodes = useMemo(() => nodesQuery.data?.items ?? [], [nodesQuery.data?.items]);
  const pairedNodes = useMemo(() => nodes.filter((node) => node.status === "paired"), [nodes]);

  const [wizardMode, setWizardMode] = useState<"closed" | "pair" | "re-pair">("closed");
  const [rePairTargetId, setRePairTargetId] = useState<string | null>(null);
  const [userCollapsedWizard, setUserCollapsedWizard] = useState(false);

  const [nodeName, setNodeName] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshUsername, setSshUsername] = useState("");
  const [probingFingerprint, setProbingFingerprint] = useState(false);
  const [fingerprintProbe, setFingerprintProbe] = useState<RemoteNodeFingerprintProbeOut | null>(
    null,
  );
  const [fingerprintConfirmed, setFingerprintConfirmed] = useState(false);
  const [bootstrapMethod, setBootstrapMethod] = useState<RemoteBootstrapAuthMethod>("password");
  const [bootstrapPassword, setBootstrapPassword] = useState("");
  const [bootstrapPrivateKey, setBootstrapPrivateKey] = useState("");
  const [bootstrapPassphrase, setBootstrapPassphrase] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null);
  const [pendingManualCommands, setPendingManualCommands] = useState<Record<string, string>>({});
  const [unpairReceipts, setUnpairReceipts] = useState<Record<string, UnpairRemoteComputeNodeOut>>(
    {},
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const lastSyncedNodeRef = useRef<RemoteComputeNodeOut | null>(null);
  const onSelectNodeRef = useRef(onSelectNode);
  onSelectNodeRef.current = onSelectNode;

  const notifySelectedNode = (node: RemoteComputeNodeOut | null) => {
    lastSyncedNodeRef.current = node;
    onSelectNodeRef.current(node);
  };

  const clearEphemeralBootstrapSecrets = () => {
    setBootstrapPassword("");
    setBootstrapPrivateKey("");
    setBootstrapPassphrase("");
  };

  useEffect(() => {
    if (nodesQuery.isPending) return;
    const current = selectedNodeId
      ? (pairedNodes.find((node) => node.id === selectedNodeId) ?? null)
      : null;
    const target = current ?? pairedNodes[0] ?? null;
    if (
      target?.id !== lastSyncedNodeRef.current?.id ||
      target?.status !== lastSyncedNodeRef.current?.status
    ) {
      lastSyncedNodeRef.current = target;
      onSelectNodeRef.current(target);
    }
  }, [nodesQuery.isPending, pairedNodes, selectedNodeId]);

  useEffect(() => {
    if (nodesQuery.isPending) return;
    if (pairedNodes.length === 0 && wizardMode === "closed" && !userCollapsedWizard) {
      setWizardMode("pair");
    }
  }, [nodesQuery.isPending, pairedNodes.length, wizardMode, userCollapsedWizard]);

  const invalidateNodes = async () => {
    await queryClient.invalidateQueries({ queryKey: ADMIN_REMOTE_NODES_QUERY_KEY_PREFIX });
  };

  const openPairWizard = () => {
    clearEphemeralBootstrapSecrets();
    setRePairTargetId(null);
    setNodeName("");
    setSshHost("");
    setSshPort("22");
    setSshUsername("");
    setFingerprintProbe(null);
    setFingerprintConfirmed(false);
    setBootstrapMethod("password");
    setErrorMsg(null);
    setNotice(null);
    setUserCollapsedWizard(false);
    setWizardMode("pair");
  };

  const openRePairWizard = (node: RemoteComputeNodeOut) => {
    clearEphemeralBootstrapSecrets();
    setRePairTargetId(node.id);
    setNodeName(node.name);
    setSshHost(node.ssh_host);
    setSshPort(String(node.ssh_port || 22));
    setSshUsername(node.ssh_username);
    setFingerprintProbe(null);
    setFingerprintConfirmed(false);
    setBootstrapMethod("password");
    setErrorMsg(null);
    setNotice(null);
    setUserCollapsedWizard(false);
    setWizardMode("re-pair");
  };

  const closeWizard = () => {
    clearEphemeralBootstrapSecrets();
    setRePairTargetId(null);
    setUserCollapsedWizard(true);
    setWizardMode("closed");
  };

  const handleProbeFingerprint = async () => {
    const cleanedHost = sshHost.trim();
    const parsedPort = Number.parseInt(sshPort, 10);
    if (!cleanedHost) {
      setErrorMsg("请先填写远端主机地址。");
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg("SSH 端口须为 1..65535 的整数。");
      return;
    }
    setErrorMsg(null);
    setNotice(null);
    setProbingFingerprint(true);
    setFingerprintProbe(null);
    setFingerprintConfirmed(false);
    try {
      const probed = await adminRemoteNodesApi.probeFingerprint({
        ssh_host: cleanedHost,
        ssh_port: parsedPort,
      });
      setFingerprintProbe(probed);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "探测远端主机 SSH 指纹失败。");
    } finally {
      setProbingFingerprint(false);
    }
  };

  const handlePairSubmit = async () => {
    const cleanedHost = sshHost.trim();
    const cleanedUser = sshUsername.trim();
    const parsedPort = Number.parseInt(sshPort, 10);
    if (!cleanedHost || !cleanedUser) {
      setErrorMsg("请填写远端主机地址和 SSH 登录用户名。");
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg("SSH 端口须为 1..65535 的整数。");
      return;
    }
    if (!fingerprintProbe || !fingerprintConfirmed) {
      setErrorMsg("请先探测并勾选确认远端主机指纹。");
      return;
    }
    if (bootstrapMethod === "password" && !bootstrapPassword) {
      setErrorMsg("请填写一次性引导密码。");
      return;
    }
    if (bootstrapMethod === "private_key" && !bootstrapPrivateKey.trim()) {
      setErrorMsg("请填写一次性引导私钥。");
      return;
    }

    const payload: PairRemoteComputeNodeIn = {
      name: nodeName.trim() || `${cleanedUser}@${cleanedHost}`,
      ssh_host: cleanedHost,
      ssh_port: parsedPort,
      ssh_username: cleanedUser,
      expected_host_key_fingerprint: fingerprintProbe.fingerprint,
      host_key_type: fingerprintProbe.key_type,
      bootstrap_auth_method: bootstrapMethod,
      ...(bootstrapMethod === "password" ? { bootstrap_password: bootstrapPassword } : {}),
      ...(bootstrapMethod === "private_key"
        ? {
            bootstrap_private_key: bootstrapPrivateKey,
            ...(bootstrapPassphrase ? { bootstrap_passphrase: bootstrapPassphrase } : {}),
          }
        : {}),
    };

    clearEphemeralBootstrapSecrets();
    setSubmitting(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res =
        wizardMode === "re-pair" && rePairTargetId
          ? await adminRemoteNodesApi.rePairNode(rePairTargetId, payload)
          : await adminRemoteNodesApi.pairNode(payload);
      await invalidateNodes();
      if (res.pairing_command) {
        setPendingManualCommands((prev) => ({
          ...prev,
          [res.node.id]: res.pairing_command ?? "",
        }));
        setNotice("已生成单行配对命令。请在目标主机执行该命令后点击「确认配对」。");
        setUserCollapsedWizard(true);
        setWizardMode("closed");
        setRePairTargetId(null);
      } else if (res.node.status === "paired") {
        notifySelectedNode(res.node);
        setNotice(`已完成「${res.node.name}」一次性配对，后续操作无需重复输入 SSH 凭据。`);
        setUserCollapsedWizard(true);
        setWizardMode("closed");
        setRePairTargetId(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "远端节点配对失败。");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmPair = async (node: RemoteComputeNodeOut) => {
    setBusyNodeId(node.id);
    setErrorMsg(null);
    setNotice(null);
    try {
      const confirmed = await adminRemoteNodesApi.confirmPair(node.id);
      setPendingManualCommands((prev) => {
        const next = { ...prev };
        delete next[node.id];
        return next;
      });
      await invalidateNodes();
      if (confirmed.status === "paired") {
        notifySelectedNode(confirmed);
        setNotice(`节点「${confirmed.name}」配对已验证通过，可直接复用。`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "确认远端节点配对失败。");
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleUnpair = async (node: RemoteComputeNodeOut) => {
    setBusyNodeId(node.id);
    setErrorMsg(null);
    setNotice(null);
    try {
      const receipt = await adminRemoteNodesApi.unpairNode(node.id);
      setUnpairReceipts((prev) => ({ ...prev, [node.id]: receipt }));
      if (selectedNodeId === node.id) {
        const nextPaired = pairedNodes.find((item) => item.id !== node.id) ?? null;
        notifySelectedNode(nextPaired);
      }
      await invalidateNodes();
      setNotice(
        receipt.node.remote_cleanup_status === "verified"
          ? `节点「${node.name}」已完成本地撤销与远端公钥清理。`
          : `节点「${node.name}」已在本地撤销凭据，远端公钥待清理。`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "解绑远端节点失败。");
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleMarkCleaned = async (node: RemoteComputeNodeOut) => {
    setBusyNodeId(node.id);
    setErrorMsg(null);
    setNotice(null);
    try {
      await adminRemoteNodesApi.markCleaned(node.id);
      setUnpairReceipts((prev) => {
        const next = { ...prev };
        delete next[node.id];
        return next;
      });
      await invalidateNodes();
      setNotice(`已确认节点「${node.name}」完成远端公钥清理。`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "确认远端清理状态失败。");
    } finally {
      setBusyNodeId(null);
    }
  };

  const wizardOpen = wizardMode !== "closed";
  const nameInputId = `${idPrefix}-node-name`;
  const hostInputId = `${idPrefix}-ssh-host`;
  const portInputId = `${idPrefix}-ssh-port`;
  const userInputId = `${idPrefix}-ssh-user`;
  const bootstrapSelectId = `${idPrefix}-bootstrap-method`;
  const bootstrapHintId = `${idPrefix}-bootstrap-hint`;
  const bootstrapSecretId = `${idPrefix}-bootstrap-secret`;
  const bootstrapPassphraseId = `${idPrefix}-bootstrap-passphrase`;

  const canSubmitPair =
    !submitting &&
    Boolean(sshHost.trim()) &&
    Boolean(sshUsername.trim()) &&
    Boolean(fingerprintProbe) &&
    fingerprintConfirmed &&
    (bootstrapMethod === "manual_command" ||
      (bootstrapMethod === "password"
        ? bootstrapPassword.length > 0
        : bootstrapPrivateKey.trim().length > 0));

  return (
    <section
      aria-label="已配对远端节点"
      className={cn("flex flex-col gap-3 border-y border-border py-3", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <KeyRound size={14} className="text-muted-foreground" />
          <span className="text-sm font-medium text-foreground">已配对远端节点</span>
          <Badge variant={pairedNodes.length > 0 ? "success" : "outline"}>
            <span className="font-sans tabular-nums">
              {pairedNodes.length > 0 ? `${pairedNodes.length} 个可用` : "未配对"}
            </span>
          </Badge>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={nodesQuery.isFetching || disabled}
            onClick={() => void nodesQuery.refetch()}
          >
            {nodesQuery.isFetching ? <Spinner className="size-3" /> : <RefreshCw size={12} />}
            刷新
          </Button>
          {wizardOpen ? (
            pairedNodes.length > 0 && (
              <Button type="button" size="xs" variant="ghost" onClick={closeWizard}>
                收起配对向导
              </Button>
            )
          ) : (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={disabled}
              onClick={openPairWizard}
            >
              <Plus size={12} />
              配对新远端节点
            </Button>
          )}
        </div>
      </div>

      {nodesQuery.isPending ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>正在加载已配对远端节点…</span>
        </div>
      ) : nodesQuery.isError ? (
        <p role="alert" className="m-0 text-xs text-status-danger">
          加载远端节点失败：{nodesQuery.error.message}
        </p>
      ) : nodes.length > 0 ? (
        <div className="flex flex-col divide-y divide-border/60">
          {nodes.map((node) => {
            const statusMeta = NODE_STATUS_META[node.status];
            const isSelected = node.status === "paired" && selectedNodeId === node.id;
            const isRowBusy = busyNodeId === node.id;
            const manualCmd = pendingManualCommands[node.id];
            const receipt = unpairReceipts[node.id];
            const showCleanupPending = needsRemoteCleanup(node);

            return (
              <div key={node.id} className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {node.status === "paired" ? (
                      <button
                        type="button"
                        disabled={disabled}
                        aria-pressed={isSelected}
                        onClick={() => notifySelectedNode(node)}
                        className={cn(
                          "inline-flex h-(--sc-ctrl-h-xs) items-center gap-1.5 rounded-md border px-(--sc-ctrl-px-xs) text-xs font-medium leading-none transition-colors",
                          isSelected
                            ? "border-primary bg-primary/10 text-foreground"
                            : "border-border bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                        )}
                      >
                        {isSelected && <Check size={12} className="text-primary" />}
                        <span>{isSelected ? "已选定" : "选用"}</span>
                      </button>
                    ) : null}
                    <span className="text-sm font-medium text-foreground">{node.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">
                      {node.ssh_username}@{node.ssh_host}:{node.ssh_port}
                    </span>
                    <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                    <span className="font-sans text-xs tabular-nums text-muted-foreground">
                      第 {node.key_generation} 代密钥
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {node.status === "pending_pair" && (
                      <Button
                        type="button"
                        size="xs"
                        variant="primary"
                        disabled={disabled || isRowBusy}
                        onClick={() => void handleConfirmPair(node)}
                      >
                        {isRowBusy && <Spinner className="size-3" />}
                        确认配对
                      </Button>
                    )}
                    {(node.status === "paired" ||
                      node.status === "fingerprint_mismatch" ||
                      node.status === "pending_pair") && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={disabled || isRowBusy}
                        onClick={() => openRePairWizard(node)}
                      >
                        <RefreshCw size={12} />
                        重新配对
                      </Button>
                    )}
                    {(node.status === "paired" ||
                      node.status === "fingerprint_mismatch" ||
                      node.status === "pending_pair") && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-status-danger"
                        disabled={disabled || isRowBusy}
                        onClick={() => void handleUnpair(node)}
                      >
                        {isRowBusy ? <Spinner className="size-3" /> : <Unlink size={12} />}
                        解绑
                      </Button>
                    )}
                    {showCleanupPending && (
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={disabled || isRowBusy}
                        onClick={() => void handleMarkCleaned(node)}
                      >
                        {isRowBusy && <Spinner className="size-3" />}
                        已清理确认
                      </Button>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span>
                    主机指纹：
                    <span className="break-all font-mono text-foreground">
                      {node.host_key_fingerprint}
                    </span>
                  </span>
                  {node.ssh_key_fingerprint && (
                    <span>
                      配对公钥：
                      <span className="font-mono">{node.ssh_key_fingerprint}</span>
                    </span>
                  )}
                </div>

                {node.status === "fingerprint_mismatch" && (
                  <div
                    role="alert"
                    className="rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
                  >
                    检测到远端主机指纹变化
                    {node.last_observed_fingerprint ? (
                      <>
                        （当前观测值：
                        <span className="font-mono">{node.last_observed_fingerprint}</span>）
                      </>
                    ) : null}
                    ，已暂停该节点的自动连接。请核实目标主机身份后点击「重新配对」。
                  </div>
                )}

                {node.status === "pending_pair" && manualCmd && (
                  <div className="flex flex-col gap-1.5 rounded-md bg-muted/40 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        在目标主机执行此单行命令，然后点击上方「确认配对」
                      </span>
                      <CopyValueButton value={manualCmd} label="复制单行配对命令" />
                    </div>
                    <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-foreground">
                      {manualCmd}
                    </pre>
                  </div>
                )}

                {showCleanupPending && (
                  <div className="flex flex-col gap-1.5 rounded-md bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution">
                    <div className="flex flex-wrap items-center gap-2 font-medium">
                      <span>本地凭据已立即撤销</span>
                      <span>·</span>
                      <span>
                        远端公钥清理状态：
                        {node.remote_cleanup_status === "failed"
                          ? "自动清理失败，待手动清理"
                          : "待清理"}
                      </span>
                    </div>
                    {node.remote_cleanup_error && (
                      <p className="m-0 text-xs">{node.remote_cleanup_error}</p>
                    )}
                    {receipt &&
                      (receipt.disconnected_inference_channels.length > 0 ||
                        receipt.disconnected_training_nodes.length > 0) && (
                        <p className="m-0 font-sans text-xs tabular-nums">
                          已同时断开 {receipt.disconnected_inference_channels.length} 个推理通道、
                          {receipt.disconnected_training_nodes.length} 个训练节点。
                        </p>
                      )}
                    {receipt?.cleanup_command && (
                      <div className="flex flex-col gap-1 text-foreground">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium">远端手动清理命令</span>
                          <CopyValueButton
                            value={receipt.cleanup_command}
                            label="复制远端清理命令"
                          />
                        </div>
                        <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-background/80 px-2 py-1.5 font-mono text-xs text-foreground">
                          {receipt.cleanup_command}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="m-0 text-xs text-muted-foreground">
          尚未配对远端节点。完成一次主机指纹核对与受限配对后，后续部署、升级、运维和回程探测均直接复用，不再重复输入密码或私钥。
        </p>
      )}

      {wizardOpen && (
        <div className="flex flex-col gap-3 border-t border-border pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              {wizardMode === "re-pair" ? "重新配对远端节点" : "一次性配对新远端节点"}
            </span>
            <span className="text-xs text-muted-foreground">
              步骤：探测并核对指纹 → 选择一次性引导或单行命令 → 保存平台专用配对密钥
            </span>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
            <div className="flex flex-col gap-1">
              <label htmlFor={nameInputId} className="text-xs font-medium text-foreground">
                节点别名（可选）
              </label>
              <Input
                id={nameInputId}
                value={nodeName}
                onChange={(e) => setNodeName(e.target.value)}
                placeholder="gpu-worker-01"
                disabled={submitting || disabled}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={hostInputId} className="text-xs font-medium text-foreground">
                远端主机地址
              </label>
              <Input
                id={hostInputId}
                value={sshHost}
                onChange={(e) => {
                  setSshHost(e.target.value);
                  setFingerprintProbe(null);
                  setFingerprintConfirmed(false);
                }}
                placeholder="192.168.1.100"
                className="font-mono"
                disabled={submitting || disabled}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={portInputId} className="text-xs font-medium text-foreground">
                SSH 端口
              </label>
              <Input
                id={portInputId}
                type="number"
                min={1}
                max={65535}
                value={sshPort}
                onChange={(e) => {
                  setSshPort(e.target.value);
                  setFingerprintProbe(null);
                  setFingerprintConfirmed(false);
                }}
                className="font-mono tabular-nums"
                disabled={submitting || disabled}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={userInputId} className="text-xs font-medium text-foreground">
                SSH 用户名
              </label>
              <Input
                id={userInputId}
                value={sshUsername}
                onChange={(e) => setSshUsername(e.target.value)}
                placeholder="ubuntu"
                className="font-mono"
                disabled={submitting || disabled}
              />
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">1. 探测并确认主机指纹</span>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={probingFingerprint || submitting || disabled || !sshHost.trim()}
                onClick={() => void handleProbeFingerprint()}
              >
                {probingFingerprint ? <Spinner className="size-3.5" /> : <ShieldCheck size={13} />}
                {probingFingerprint ? "探测指纹中…" : "探测主机指纹"}
              </Button>
            </div>
            {fingerprintProbe && (
              <div className="flex flex-col gap-2 rounded-md bg-muted/40 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{fingerprintProbe.key_type}</Badge>
                  <span className="break-all font-mono text-foreground">
                    {fingerprintProbe.fingerprint}
                  </span>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-2 text-foreground">
                  <Checkbox
                    checked={fingerprintConfirmed}
                    onCheckedChange={(checked) => setFingerprintConfirmed(Boolean(checked))}
                  />
                  <span>我已核对上述 SSH 主机指纹与目标机器一致</span>
                </label>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-1">
              <label htmlFor={bootstrapSelectId} className="text-xs font-medium text-foreground">
                2. 一次性引导方式
              </label>
              <Select
                id={bootstrapSelectId}
                label="一次性引导方式"
                aria-describedby={bootstrapHintId}
                className="w-full"
                value={bootstrapMethod}
                disabled={submitting || disabled}
                onValueChange={(next) => {
                  clearEphemeralBootstrapSecrets();
                  setBootstrapMethod(
                    next === "private_key" || next === "manual_command" ? next : "password",
                  );
                }}
                items={BOOTSTRAP_AUTH_ITEMS}
              />
              <span id={bootstrapHintId} className="text-xs text-muted-foreground">
                {BOOTSTRAP_AUTH_HINTS[bootstrapMethod]}
              </span>
            </div>

            {bootstrapMethod === "password" && (
              <div className="flex flex-col gap-1">
                <label htmlFor={bootstrapSecretId} className="text-xs font-medium text-foreground">
                  一次性引导密码
                </label>
                <Input
                  id={bootstrapSecretId}
                  type="password"
                  autoComplete="off"
                  value={bootstrapPassword}
                  onChange={(e) => setBootstrapPassword(e.target.value)}
                  placeholder="仅本次写入配对公钥使用，完成后立即丢弃"
                  disabled={submitting || disabled}
                />
              </div>
            )}

            {bootstrapMethod === "private_key" && (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor={bootstrapSecretId}
                    className="text-xs font-medium text-foreground"
                  >
                    一次性引导私钥（PEM）
                  </label>
                  <Textarea
                    id={bootstrapSecretId}
                    rows={3}
                    value={bootstrapPrivateKey}
                    onChange={(e) => setBootstrapPrivateKey(e.target.value)}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    className="font-mono text-xs"
                    disabled={submitting || disabled}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor={bootstrapPassphraseId}
                    className="text-xs font-medium text-foreground"
                  >
                    私钥口令（可选）
                  </label>
                  <Input
                    id={bootstrapPassphraseId}
                    type="password"
                    autoComplete="off"
                    value={bootstrapPassphrase}
                    onChange={(e) => setBootstrapPassphrase(e.target.value)}
                    disabled={submitting || disabled}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {pairedNodes.length > 0 && (
              <Button type="button" size="xs" variant="ghost" onClick={closeWizard}>
                取消
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="primary"
              disabled={!canSubmitPair || disabled}
              onClick={() => void handlePairSubmit()}
            >
              {submitting && <Spinner className="size-3" />}
              {submitting
                ? "配对中…"
                : bootstrapMethod === "manual_command"
                  ? "生成单行配对命令"
                  : wizardMode === "re-pair"
                    ? "完成重新配对"
                    : "完成一次性配对"}
            </Button>
          </div>
        </div>
      )}

      {notice && (
        <p role="status" className="m-0 text-xs text-status-positive">
          {notice}
        </p>
      )}
      {errorMsg && (
        <div
          role="alert"
          className="rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          {errorMsg}
        </div>
      )}
    </section>
  );
}
