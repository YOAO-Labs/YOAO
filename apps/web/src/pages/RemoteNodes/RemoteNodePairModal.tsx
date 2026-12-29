import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Check, KeyRound, ShieldAlert, ShieldCheck } from "lucide-react";

import {
  adminRemoteNodesApi,
  type PairRemoteComputeNodeIn,
  type RemoteBootstrapAuthMethod,
  type RemoteComputeNodeOut,
  type RemoteNodeFingerprintProbeOut,
} from "@/api/adminRemoteNodes";
import { ApiError } from "@/api/client";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Modal } from "@/components/ui/Modal";

const BOOTSTRAP_AUTH_ITEMS: Array<{ value: RemoteBootstrapAuthMethod; label: string }> = [
  { value: "password", label: "一次性引导密码" },
  { value: "private_key", label: "一次性引导私钥" },
  { value: "manual_command", label: "单行配对命令（免提交凭据）" },
];

const BOOTSTRAP_AUTH_HINTS: Record<RemoteBootstrapAuthMethod, string> = {
  password: "仅本次配对内存写入平台专用公钥后立即清除，后续部署、训练与运维不再要求输入密码。",
  private_key: "仅本次配对内存写入平台专用公钥后立即清除，不写入磁盘、日志或浏览器存储。",
  manual_command: "无需在浏览器提交密码或私钥，由平台生成单行命令供在远端主机执行后验证连接。",
};

function hostKeyCommand(keyType: string): string {
  if (keyType === "ssh-ed25519") return "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub";
  if (keyType === "ssh-rsa" || keyType.startsWith("rsa-sha2-")) {
    return "ssh-keygen -lf /etc/ssh/ssh_host_rsa_key.pub";
  }
  if (keyType.startsWith("ecdsa-")) return "ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub";
  return 'for key in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$key"; done';
}

export type RemoteNodePairModalMode =
  | { kind: "pair" }
  | { kind: "re-pair"; target: RemoteComputeNodeOut };

interface RemoteNodePairModalProps {
  mode: RemoteNodePairModalMode;
  onClose: () => void;
  onChanged: () => void;
  onReview: (nodeId: string | null, message: string) => void;
  returnFlowAction?: { label: string; onReturn: () => void } | null;
}

export function RemoteNodePairModal({
  mode,
  onClose,
  onChanged,
  onReview,
  returnFlowAction,
}: RemoteNodePairModalProps): ReactNode {
  const idPrefix = useId();
  const hostInputRef = useRef<HTMLInputElement>(null);
  const probeSeqRef = useRef(0);

  const isRePair = mode.kind === "re-pair";
  const target = mode.kind === "re-pair" ? mode.target : null;

  const [name, setName] = useState(target?.name ?? "");
  const [sshHost, setSshHost] = useState(target?.ssh_host ?? "");
  const [sshPort, setSshPort] = useState(String(target?.ssh_port ?? 22));
  const [sshUsername, setSshUsername] = useState(target?.ssh_username ?? "");
  const [probe, setProbe] = useState<RemoteNodeFingerprintProbeOut | "probing" | null>(null);
  const probeResult = probe === "probing" ? null : probe;
  const parsedPort = Number(sshPort.trim() || "22");
  const [fingerprintConfirmed, setFingerprintConfirmed] = useState(false);
  const [bootstrapMethod, setBootstrapMethod] = useState<RemoteBootstrapAuthMethod>("password");
  const [bootstrapPassword, setBootstrapPassword] = useState("");
  const [bootstrapPrivateKey, setBootstrapPrivateKey] = useState("");
  const [bootstrapPassphrase, setBootstrapPassphrase] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [manualPending, setManualPending] = useState<{
    node: RemoteComputeNodeOut;
    command: string;
  } | null>(null);
  const [completedNode, setCompletedNode] = useState<RemoteComputeNodeOut | null>(null);

  const clearEphemeralCredentials = () => {
    setBootstrapPassword("");
    setBootstrapPrivateKey("");
    setBootstrapPassphrase("");
  };

  const invalidateFingerprintProbe = () => {
    probeSeqRef.current += 1;
    setProbe(null);
    setFingerprintConfirmed(false);
    clearEphemeralCredentials();
    setErrorMsg(null);
  };

  const handleProbeFingerprint = async () => {
    const trimmedHost = sshHost.trim();
    if (!trimmedHost) {
      setErrorMsg("请先填写远端主机 IP 或域名再探测指纹。");
      hostInputRef.current?.focus();
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg("SSH 端口必须是 1 到 65535 之间的整数。");
      return;
    }
    invalidateFingerprintProbe();
    const seq = probeSeqRef.current;
    setProbe("probing");
    try {
      const probed = await adminRemoteNodesApi.probeFingerprint({
        ssh_host: trimmedHost,
        ssh_port: parsedPort,
      });
      if (probeSeqRef.current === seq) setProbe(probed);
    } catch (err) {
      if (probeSeqRef.current !== seq) return;
      setProbe(null);
      setErrorMsg(
        err instanceof Error
          ? `${err.message} 请检查目标主机 SSH 网络连通性与端口后重试。`
          : "无法探测远端主机指纹，请检查主机地址与端口。",
      );
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);

    const trimmedHost = sshHost.trim();
    const trimmedUser = sshUsername.trim();

    if (!trimmedHost || !trimmedUser) {
      setErrorMsg("请填写远端主机地址和 SSH 登录用户名。");
      hostInputRef.current?.focus();
      return;
    }
    if (!probeResult || !fingerprintConfirmed) {
      setErrorMsg("请先探测并勾选确认远端主机 SSH 指纹。");
      return;
    }
    if (bootstrapMethod === "password" && !bootstrapPassword) {
      setErrorMsg("请填写一次性引导密码，或切换为单行配对命令模式。");
      return;
    }
    if (bootstrapMethod === "private_key" && !bootstrapPrivateKey.trim()) {
      setErrorMsg("请粘贴一次性引导私钥，或切换为单行配对命令模式。");
      return;
    }

    const payload: PairRemoteComputeNodeIn = {
      name: name.trim() || `${trimmedUser}@${trimmedHost}`,
      ssh_host: trimmedHost,
      ssh_port: parsedPort,
      ssh_username: trimmedUser,
      expected_host_key_fingerprint: probeResult.fingerprint,
      host_key_type: probeResult.key_type,
      bootstrap_auth_method: bootstrapMethod,
      ...(bootstrapMethod === "password" ? { bootstrap_password: bootstrapPassword } : {}),
      ...(bootstrapMethod === "private_key"
        ? {
            bootstrap_private_key: bootstrapPrivateKey,
            ...(bootstrapPassphrase ? { bootstrap_passphrase: bootstrapPassphrase } : {}),
          }
        : {}),
    };

    clearEphemeralCredentials();
    setSubmitting(true);
    try {
      const res = target
        ? await adminRemoteNodesApi.rePairNode(target.id, payload)
        : await adminRemoteNodesApi.pairNode(payload);
      if (res.node.status === "pending_pair" && res.pairing_command) {
        setManualPending({ node: res.node, command: res.pairing_command });
      } else if (res.node.status === "paired") {
        setCompletedNode(res.node);
      } else {
        onReview(res.node.id, "配对尚未完成，请查看节点当前状态。");
        return;
      }
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        invalidateFingerprintProbe();
        if (target) onReview(target.id, "节点状态已变化，请核对最新主机指纹。");
        else setErrorMsg(`${err.message} 请重新探测主机指纹。`);
      } else if (
        err instanceof ApiError &&
        ((err.status < 500 && err.status !== 408) ||
          err.code === "ssh_connection_failed" ||
          err.code === "ssh_host_probe_failed")
      ) {
        setErrorMsg(err.message);
      } else {
        onReview(target?.id ?? null, "未能确认配对结果，请先核对节点状态，不要重复配对。");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmManual = async () => {
    if (!manualPending || submitting) return;
    setSubmitting(true);
    try {
      const verified = await adminRemoteNodesApi.confirmPair(manualPending.node.id);
      onChanged();
      setManualPending(null);
      setCompletedNode(verified);
    } catch (err) {
      onReview(
        manualPending.node.id,
        err instanceof ApiError ? err.message : "未能确认验证结果，请查看节点当前状态。",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const nameId = `${idPrefix}-name`;
  const hostId = `${idPrefix}-host`;
  const portId = `${idPrefix}-port`;
  const userId = `${idPrefix}-user`;
  const pwdId = `${idPrefix}-pwd`;
  const keyId = `${idPrefix}-key`;
  const passId = `${idPrefix}-pass`;

  const modalTitle = completedNode
    ? `配对已完成 · ${completedNode.name}`
    : manualPending
      ? `执行单行配对命令 · ${manualPending.node.name}`
      : isRePair
        ? `重新配对远端节点 · ${target?.name ?? ""}`
        : "配对 SSH 远端算力节点";

  return (
    <Modal
      open
      onClose={() => {
        if (!submitting) onClose();
      }}
      title={modalTitle}
      width={640}
    >
      {completedNode ? (
        <div className="flex flex-col gap-4 text-sm">
          <div className="flex items-center gap-2 rounded-lg bg-status-positive-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-positive">
            <Check size={14} className="shrink-0" aria-hidden="true" />
            <span>
              远端节点 <strong className="font-medium">{completedNode.name}</strong>（
              <span className="font-mono">
                {completedNode.ssh_username}@{completedNode.ssh_host}:{completedNode.ssh_port}
              </span>
              ）已通过免密连接验证，可用于在线训练与 SSH 推理部署。
            </span>
          </div>
          <div className="flex justify-end gap-2">
            {returnFlowAction && (
              <Button
                type="button"
                size="sm"
                variant="primary"
                onClick={() => {
                  onClose();
                  returnFlowAction.onReturn();
                }}
              >
                {returnFlowAction.label}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant={returnFlowAction ? "default" : "primary"}
              onClick={onClose}
            >
              完成
            </Button>
          </div>
        </div>
      ) : manualPending ? (
        <div className="flex flex-col gap-4 text-sm">
          <p className="m-0 text-xs text-muted-foreground">
            请在目标主机{" "}
            <span className="font-mono text-foreground">{manualPending.node.ssh_host}</span> 上以{" "}
            <span className="font-mono text-foreground">{manualPending.node.ssh_username}</span>{" "}
            账户执行下方单行命令，将平台专用受限公钥写入{" "}
            <span className="font-mono">~/.ssh/authorized_keys</span>：
          </p>
          <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
            <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
              {manualPending.command}
            </code>
            <CopyValueButton value={manualPending.command} label="复制单行配对命令" />
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            若离开页面，稍后仍可在「远端节点」详情中重新复制同一条命令，无需重新生成密钥。
          </p>
          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={submitting}
              onClick={onClose}
            >
              稍后验证
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={submitting}
              onClick={() => void handleConfirmManual()}
            >
              {submitting ? "验证中…" : "已执行，验证连接"}
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4" noValidate>
          {isRePair && target && (
            <div className="flex flex-col gap-1.5 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
              <div className="flex items-center gap-1.5 font-medium text-status-caution">
                <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
                <span>重新配对将轮换平台专用密钥并替换旧公钥代次</span>
              </div>
              <p className="m-0 text-foreground">
                完成后原密钥代次（g{target.key_generation}
                ）将失效。请核对最新主机指纹并在同一步完成授权。
              </p>
              {target.status === "fingerprint_mismatch" && (
                <div className="mt-1 flex flex-col gap-1 border-t border-border pt-1.5 font-mono text-xs">
                  <div>
                    <span className="font-sans text-muted-foreground">已信任旧指纹：</span>
                    <span className="break-all text-foreground">{target.host_key_fingerprint}</span>
                  </div>
                  {target.last_observed_fingerprint && (
                    <div>
                      <span className="font-sans text-status-danger">最近观测新指纹：</span>
                      <span className="break-all text-status-danger">
                        {target.last_observed_fingerprint}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor={nameId} className="text-xs font-medium text-foreground">
                节点名称（可选）
              </label>
              <Input
                id={nameId}
                name="name"
                disabled={submitting}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="GPU 训练机 17"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={userId} className="text-xs font-medium text-foreground">
                SSH 用户名
              </label>
              <Input
                id={userId}
                name="ssh_username"
                disabled={submitting}
                value={sshUsername}
                onChange={(e) => {
                  setSshUsername(e.target.value);
                  clearEphemeralCredentials();
                }}
                placeholder="yoao"
                className="font-mono"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={hostId} className="text-xs font-medium text-foreground">
                SSH 主机 IP / 域名
              </label>
              <Input
                ref={hostInputRef}
                id={hostId}
                name="ssh_host"
                disabled={submitting}
                value={sshHost}
                onChange={(e) => {
                  setSshHost(e.target.value);
                  invalidateFingerprintProbe();
                }}
                placeholder="10.20.30.40"
                className="font-mono"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={portId} className="text-xs font-medium text-foreground">
                SSH 端口
              </label>
              <Input
                id={portId}
                name="ssh_port"
                disabled={submitting}
                inputMode="numeric"
                value={sshPort}
                onChange={(e) => {
                  setSshPort(e.target.value);
                  invalidateFingerprintProbe();
                }}
                placeholder="22"
                className="font-mono"
              />
            </div>
          </div>

          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                第 1 步：探测并核对主机 SSH 指纹
              </span>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={probe === "probing" || submitting}
                onClick={() => void handleProbeFingerprint()}
              >
                <ShieldCheck size={12} aria-hidden="true" />
                {probe === "probing" ? "探测中…" : probeResult ? "重新探测指纹" : "探测主机指纹"}
              </Button>
            </div>

            {probeResult ? (
              <div className="flex flex-col gap-2 rounded-md border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge variant="outline">{probeResult.key_type}</Badge>
                  <code className="min-w-0 flex-1 break-all font-mono text-foreground">
                    {probeResult.fingerprint}
                  </code>
                  <CopyValueButton value={probeResult.fingerprint} label="复制探测到的主机指纹" />
                </div>
                <p className="m-0 text-muted-foreground">
                  在目标主机的可信终端执行{" "}
                  <code className="break-all font-mono">
                    {hostKeyCommand(probeResult.key_type)}
                  </code>
                  ，核对 {probeResult.key_type} 指纹一致后再确认。
                </p>
                <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-foreground">
                  <Checkbox
                    disabled={submitting}
                    checked={fingerprintConfirmed}
                    onCheckedChange={(checked) => {
                      if (checked !== true) clearEphemeralCredentials();
                      setFingerprintConfirmed(checked === true);
                    }}
                  />
                  <span>
                    {isRePair ? "我已核对新主机指纹并同意轮换专用密钥" : "我已核对并信任该主机指纹"}
                  </span>
                </label>
              </div>
            ) : (
              <p className="m-0 text-xs text-muted-foreground">
                输入主机与端口后点击「探测主机指纹」。修改主机或端口会清除上次探测结果。
              </p>
            )}
          </div>

          {probeResult && fingerprintConfirmed && (
            <div className="flex flex-col gap-2 border-t border-border pt-3">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  第 2 步：选择一次性引导授权方式
                </span>
                <Select
                  label="一次性引导授权方式"
                  className="w-full"
                  disabled={submitting}
                  value={bootstrapMethod}
                  onValueChange={(next) => {
                    clearEphemeralCredentials();
                    setBootstrapMethod(next);
                  }}
                  items={BOOTSTRAP_AUTH_ITEMS}
                />
                <p className="m-0 text-xs text-muted-foreground">
                  {BOOTSTRAP_AUTH_HINTS[bootstrapMethod]}
                </p>
              </div>

              {bootstrapMethod === "password" && (
                <div className="flex flex-col gap-1">
                  <label htmlFor={pwdId} className="text-xs font-medium text-foreground">
                    一次性引导密码
                  </label>
                  <Input
                    id={pwdId}
                    disabled={submitting}
                    type="password"
                    autoComplete="off"
                    value={bootstrapPassword}
                    onChange={(e) => setBootstrapPassword(e.target.value)}
                    placeholder="仅本次写入公钥使用，不落盘"
                  />
                </div>
              )}

              {bootstrapMethod === "private_key" && (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={keyId} className="text-xs font-medium text-foreground">
                      一次性引导私钥（PEM / OpenSSH）
                    </label>
                    <Textarea
                      id={keyId}
                      disabled={submitting}
                      autoComplete="off"
                      data-agent-secret
                      rows={4}
                      value={bootstrapPrivateKey}
                      onChange={(e) => setBootstrapPrivateKey(e.target.value)}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={passId} className="text-xs font-medium text-foreground">
                      私钥口令（如未加密可留空）
                    </label>
                    <Input
                      id={passId}
                      disabled={submitting}
                      type="password"
                      autoComplete="off"
                      value={bootstrapPassphrase}
                      onChange={(e) => setBootstrapPassphrase(e.target.value)}
                    />
                  </div>
                </div>
              )}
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

          <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={submitting}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type="submit" size="sm" variant="primary" disabled={submitting}>
              <KeyRound size={14} aria-hidden="true" />
              {submitting
                ? isRePair
                  ? "重新配对中…"
                  : "配对中…"
                : bootstrapMethod === "manual_command"
                  ? "生成单行配对命令"
                  : isRePair
                    ? "确认重新配对"
                    : "开始配对"}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
