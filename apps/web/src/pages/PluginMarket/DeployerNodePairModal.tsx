import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  KeyRound,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";

import {
  adminPluginDeploymentsApi,
  type PluginDeployNodePairOut,
} from "@/api/adminPluginDeployments";
import { ApiError } from "@/api/client";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Modal } from "@/components/ui/Modal";

import {
  buildDeployerBootstrapCommand,
  buildTokenFileInstallHint,
  defaultApiOriginHint,
  invalidBootstrapMessage,
} from "./deployerBootstrap";
import { isFreshPostIssuanceHeartbeat, type MergedDeployerNode } from "./deployerDomain";

const DEPLOYMENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type DeployerPairModalMode =
  | { kind: "create" }
  | { kind: "rotate"; target: MergedDeployerNode };

export interface DeployerNodePairModalProps {
  mode: DeployerPairModalMode;
  existingNodes: readonly MergedDeployerNode[];
  credentialsReady: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onRefreshLedger: () => Promise<void>;
  onOpenDetail: (node: MergedDeployerNode, autoCheck?: boolean) => void;
  onSwitchToRotate: (node: MergedDeployerNode) => void;
  returnFlowAction?: { label: string; onReturn: () => void } | null;
}

export function DeployerNodePairModal({
  mode,
  existingNodes,
  credentialsReady,
  onClose,
  onRefresh,
  onRefreshLedger,
  onOpenDetail,
  onSwitchToRotate,
  returnFlowAction,
}: DeployerNodePairModalProps): ReactNode {
  const idPrefix = useId();
  const deploymentInputRef = useRef<HTMLInputElement>(null);

  const rotateTarget = mode.kind === "rotate" ? mode.target : null;
  const isRotate = rotateTarget !== null;
  const [deployment, setDeployment] = useState(rotateTarget?.deployment ?? "");
  const [endpointHost, setEndpointHost] = useState(rotateTarget?.endpointHost ?? "");
  const [hostname, setHostname] = useState(rotateTarget?.hostname ?? "");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [rotationUnconfirmed, setRotationUnconfirmed] = useState(false);
  const [issued, setIssued] = useState<PluginDeployNodePairOut | null>(null);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [cmdMode, setCmdMode] = useState<"script" | "runner">("script");
  const [apiUrl, setApiUrl] = useState(defaultApiOriginHint);
  const [portsSpec, setPortsSpec] = useState("8005,18100-18120");
  const [imageHosts, setImageHosts] = useState("ghcr.io");

  const trimmedDeployment = deployment.trim();
  const ledgerMatch = existingNodes.find(
    (node) =>
      node.deployment === trimmedDeployment &&
      node.record &&
      (!rotateTarget || node.nodeId === rotateTarget.nodeId),
  );
  const legacyUnpairedHttpMatch =
    !isRotate &&
    !ledgerMatch &&
    existingNodes.some(
      (node) => node.deployment === trimmedDeployment && node.heartbeat?.transport === "http",
    );
  const rotateNodeId =
    isRotate && ledgerMatch?.canRotateCredential ? ledgerMatch.record?.node_id : null;
  const canSubmit =
    credentialsReady &&
    !submitting &&
    !rotationUnconfirmed &&
    (isRotate ? Boolean(rotateNodeId) : !ledgerMatch);

  const issuedAtMs = Date.parse(issued?.updated_at ?? "");
  const verifiedNode =
    issued &&
    existingNodes.find(
      (node) =>
        node.deployment === issued.deployment &&
        !node.hasIdentityConflict &&
        node.credentialState !== "revoked" &&
        isFreshPostIssuanceHeartbeat(node.heartbeat, issued.node_id, issuedAtMs),
    );

  useEffect(() => {
    if (!issued || !Number.isFinite(issuedAtMs) || verifiedNode) return;
    const timer = window.setInterval(onRefresh, 4000);
    return () => window.clearInterval(timer);
  }, [issued, issuedAtMs, verifiedNode, onRefresh]);

  const bootstrapCmd = useMemo(
    () =>
      issued
        ? buildDeployerBootstrapCommand({
            deploymentName: issued.deployment,
            endpointHost: issued.endpoint_host ?? endpointHost,
            apiUrl,
            ports: portsSpec,
            imageHosts,
            mode: cmdMode,
          })
        : "",
    [issued, endpointHost, apiUrl, portsSpec, imageHosts, cmdMode],
  );

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setFieldError(null);
    setSubmitError(null);

    if (!DEPLOYMENT_ID_RE.test(trimmedDeployment)) {
      setFieldError(
        trimmedDeployment
          ? "仅允许小写字母、数字、连字符和下划线，且须以字母或数字开头（最多 64 位）。"
          : "请输入部署器标识，例如 gpu-node-1。",
      );
      deploymentInputRef.current?.focus();
      return;
    }

    const fields = {
      deployment: trimmedDeployment,
      hostname: hostname.trim() || null,
      endpoint_host: endpointHost.trim() || null,
    };
    setSubmitting(true);
    try {
      const result = await adminPluginDeploymentsApi.pairNode(
        rotateNodeId
          ? { ...fields, mode: "rotate", expected_node_id: rotateNodeId }
          : { ...fields, mode: "create_only" },
      );
      setIssued(result);
      onRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        if (err.status === 409) await onRefreshLedger();
        setSubmitError(err.message);
      } else {
        await onRefreshLedger();
        setRotationUnconfirmed(isRotate);
        setSubmitError(
          isRotate
            ? "未收到轮换结果，旧凭据可能已失效。请查看节点，若未保存新凭据，请从详情重新轮换。"
            : "未收到签发结果。请核对台账，若已登记但未保存凭据，请轮换凭据。",
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const depInputId = `${idPrefix}-deployment`;
  const depHintId = `${idPrefix}-deployment-hint`;
  const depErrId = `${idPrefix}-deployment-err`;
  const hostInputId = `${idPrefix}-endpoint-host`;
  const hostnameInputId = `${idPrefix}-hostname`;
  const apiUrlId = `${idPrefix}-api-url`;
  const portsId = `${idPrefix}-ports`;
  const imageHostsId = `${idPrefix}-image-hosts`;

  return (
    <Modal
      open
      onClose={() => {
        if (!submitting) onClose();
      }}
      title={
        issued
          ? `保存一次性凭据 · ${issued.deployment}`
          : isRotate
            ? `轮换部署器凭据 · ${rotateTarget?.deployment ?? ""}`
            : "配对新部署器"
      }
      width={660}
    >
      {issued ? (
        <div className="flex flex-col gap-4">
          <div
            role="status"
            className="flex flex-col gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
          >
            <div className="flex items-center gap-1.5 font-medium">
              <KeyRound size={14} className="shrink-0" aria-hidden="true" />
              <span>独立凭据仅本次展示，关闭弹窗后无法再次查看</span>
            </div>
            <p className="m-0 text-foreground">
              请立即复制并保存到目标宿主机的受限凭据文件{" "}
              <span className="font-mono">~/.yoao/deployer.token</span>
              （权限 <span className="font-mono">0600</span>
              ）。若遗失，请回到节点详情执行「轮换凭据」。
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">一次性独立凭据（Token）</span>
            <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
              <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                {issued.token}
              </code>
              <CopyValueButton value={issued.token} label="复制一次性独立凭据" />
            </div>
            <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-background px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
              <code className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-xs text-muted-foreground">
                {buildTokenFileInstallHint()}
              </code>
              <CopyValueButton value={buildTokenFileInstallHint()} label="复制写入凭据文件命令" />
            </div>
          </div>

          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                宿主机接入命令（仅引用凭据文件，不内嵌密钥）
              </span>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant={cmdMode === "script" ? "default" : "ghost"}
                  onClick={() => setCmdMode("script")}
                >
                  一键引导脚本
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={cmdMode === "runner" ? "default" : "ghost"}
                  onClick={() => setCmdMode("runner")}
                >
                  手动 Runner 命令
                </Button>
              </div>
            </div>

            <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-background px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
              <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                {bootstrapCmd ?? invalidBootstrapMessage}
              </code>
              {bootstrapCmd && <CopyValueButton value={bootstrapCmd} label="复制宿主机接入命令" />}
            </div>

            <button
              type="button"
              onClick={() => setAdvancedOpen((prev) => !prev)}
              aria-expanded={advancedOpen}
              className="inline-flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground"
            >
              {advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>调整端口池、镜像白名单与平台 API 地址</span>
            </button>

            {advancedOpen && (
              <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor={apiUrlId} className="text-xs text-muted-foreground">
                    平台 API 地址
                  </label>
                  <Input
                    id={apiUrlId}
                    value={apiUrl}
                    onChange={(e) => setApiUrl(e.target.value)}
                    className="font-mono"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={portsId} className="text-xs text-muted-foreground">
                    允许端口池
                  </label>
                  <Input
                    id={portsId}
                    value={portsSpec}
                    onChange={(e) => setPortsSpec(e.target.value)}
                    className="font-mono"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={imageHostsId} className="text-xs text-muted-foreground">
                    允许镜像仓库主机
                  </label>
                  <Input
                    id={imageHostsId}
                    value={imageHosts}
                    onChange={(e) => setImageHosts(e.target.value)}
                    className="font-mono"
                  />
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs">
            <div className="flex items-center gap-2">
              {verifiedNode ? (
                <>
                  <CheckCircle2
                    size={15}
                    className="shrink-0 text-status-positive"
                    aria-hidden="true"
                  />
                  <Badge variant="success" dot>
                    已收到新凭据心跳
                  </Badge>
                  <span className="text-muted-foreground">该部署器已接入成功。</span>
                </>
              ) : !Number.isFinite(issuedAtMs) ? (
                <span className="text-status-caution">
                  缺少签发时间，无法自动确认新凭据心跳。请到节点详情核查。
                </span>
              ) : (
                <>
                  <Spinner className="size-3.5" />
                  <span className="text-muted-foreground">
                    等待节点 <span className="font-mono">{issued.deployment}</span> 使用新凭据上报
                    HTTP 心跳…
                  </span>
                </>
              )}
            </div>
            <Button type="button" size="xs" variant="ghost" onClick={onRefresh}>
              <RefreshCw size={12} aria-hidden="true" />
              立即检测
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
            {verifiedNode && (
              <Button
                type="button"
                size="sm"
                variant="default"
                onClick={() => onOpenDetail(verifiedNode, true)}
              >
                运行首次自检
              </Button>
            )}
            {verifiedNode && returnFlowAction && (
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
              variant={verifiedNode && returnFlowAction ? "default" : "primary"}
              onClick={onClose}
            >
              我已保存凭据，完成
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4" noValidate>
          {isRotate ? (
            <div className="flex flex-col gap-1.5 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground">
              <div className="flex items-center gap-1.5 font-medium text-status-caution">
                <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
                <span>轮换凭据将立即使当前独立 Token 失效</span>
              </div>
              <p className="m-0 text-muted-foreground">
                目标部署器{" "}
                <span className="font-mono text-foreground">{rotateTarget?.deployment}</span>
                （当前受影响纳管实例：
                <span className="font-sans tabular-nums text-foreground">
                  {rotateTarget?.ownedInstallationsCount ?? "未知"}
                </span>
                ）。轮换不会删除运行中的容器，但需在目标宿主机更新凭据文件并重启 Runner
                才能恢复心跳与任务领取。
              </p>
            </div>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">
              为宿主机上的 <span className="font-mono">plugin-deployer-runner</span>{" "}
              登记独立身份并签发一次性 Token。
            </p>
          )}

          {!isRotate && (
            <div className="flex flex-col gap-1">
              <label htmlFor={depInputId} className="text-xs font-medium text-foreground">
                部署器标识（deployment）
              </label>
              <Input
                ref={deploymentInputRef}
                id={depInputId}
                name="deployment"
                value={deployment}
                disabled={submitting}
                onChange={(e) => {
                  setDeployment(e.target.value);
                  setFieldError(null);
                  setSubmitError(null);
                }}
                placeholder="gpu-node-17"
                className="font-mono"
                aria-invalid={Boolean(fieldError)}
                aria-describedby={fieldError ? `${depErrId} ${depHintId}` : depHintId}
              />
              {fieldError && (
                <p id={depErrId} role="alert" className="m-0 text-xs text-status-danger">
                  {fieldError}
                </p>
              )}
              <p id={depHintId} className="m-0 text-xs text-muted-foreground">
                唯一标识一台宿主机部署器，仅支持小写字母、数字、连字符与下划线。
              </p>
            </div>
          )}

          {ledgerMatch && !isRotate && !submitting && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs"
            >
              <span className="text-foreground">
                部署器 <span className="font-mono">{ledgerMatch.deployment}</span>{" "}
                已有台账记录，不会重复签发凭据。
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  onClick={() => onOpenDetail(ledgerMatch)}
                >
                  查看节点
                </Button>
                {credentialsReady && ledgerMatch.canRotateCredential && (
                  <Button
                    type="button"
                    size="xs"
                    variant="primary"
                    onClick={() => onSwitchToRotate(ledgerMatch)}
                  >
                    轮换凭据
                  </Button>
                )}
              </div>
            </div>
          )}

          {legacyUnpairedHttpMatch && (
            <div className="rounded-lg bg-status-info-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground">
              检测到同名 HTTP
              部署器当前正通过共享凭据上报心跳。签发独立凭据后，该节点原有的共享凭据接入方式将立即失效，需改用新
              Token 重启 Runner。
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor={hostInputId} className="text-xs font-medium text-foreground">
                目标机 IP / 域名（可选）
              </label>
              <Input
                id={hostInputId}
                name="endpoint_host"
                value={endpointHost}
                disabled={submitting}
                onChange={(e) => setEndpointHost(e.target.value)}
                placeholder="172.26.1.17"
                className="font-mono"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={hostnameInputId} className="text-xs font-medium text-foreground">
                主机名（可选）
              </label>
              <Input
                id={hostnameInputId}
                name="hostname"
                value={hostname}
                disabled={submitting}
                onChange={(e) => setHostname(e.target.value)}
                placeholder="gpu-server-01"
                className="font-mono"
              />
            </div>
          </div>

          {!credentialsReady ? (
            <div
              role="status"
              className="flex items-center justify-between gap-2 text-xs text-status-caution"
            >
              尚未确认节点身份，请刷新节点台账和心跳。
              <Button type="button" size="xs" variant="default" onClick={onRefresh}>
                刷新状态
              </Button>
            </div>
          ) : isRotate && !ledgerMatch?.canRotateCredential ? (
            <p role="alert" className="m-0 text-xs text-status-danger">
              节点身份已变化，请返回列表核对后再轮换。
            </p>
          ) : null}

          {submitError && (
            <div
              role="alert"
              className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
            >
              {submitError}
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
            {rotationUnconfirmed && ledgerMatch ? (
              <Button
                type="button"
                size="sm"
                variant="primary"
                onClick={() => onOpenDetail(ledgerMatch)}
              >
                查看节点
              </Button>
            ) : (
              <Button type="submit" size="sm" variant="primary" disabled={!canSubmit}>
                {submitting
                  ? isRotate
                    ? "轮换中…"
                    : "签发中…"
                  : isRotate
                    ? "确认轮换凭据"
                    : "登记并签发凭据"}
              </Button>
            )}
          </div>
        </form>
      )}
    </Modal>
  );
}
