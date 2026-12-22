import { RefreshCw, Search } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";

import {
  adminPluginDeploymentsApi,
  resolveDeployerNodes,
  type PluginDeployerStatusOut,
  type ResolvePluginImageOut,
} from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi, type TrainerTrialJobOut } from "@/api/adminTrainerPlugins";
import {
  adminTrainingNodesApi,
  type DiscoveredLocalTrainerOut,
  type TrainingNodeOut,
  type TrainingNodeSlotOut,
} from "@/api/adminTrainingNodes";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";

import type { TrainerContainerOnboardPrefill } from "./PluginDeployJobViews";
import { OCI_DIGEST_RE } from "./pluginRegisterFormHelpers";
import { TrainingNodeSetupPanel } from "./TrainingNodeSetupPanel";

const AUTO_SLOT_VALUE = "__auto__";

const TRIAL_PHASE_LABELS: Record<string, string> = {
  queued: "等待训练执行器领单",
  preparing: "准备隔离试训目录",
  describing: "提取能力快照",
  validating_config: "校验训练配置契约",
  training: "执行固定样本试训",
  verifying: "核验事件、权重与成员回执",
  completed: "试训核验通过",
  failed: "试训未通过",
  cancelled: "试训已取消",
};

interface OnlineTrainingSlotSummary {
  nodeId: string;
  host: string;
  slot: TrainingNodeSlotOut;
  executionModes: string[];
  discoveredPlugins: DiscoveredLocalTrainerOut[];
}

interface DiscoveredLocalCandidate {
  key: string;
  nodeId: string;
  resourceId: string;
  slotExecutionModes: string[];
  plugin: DiscoveredLocalTrainerOut;
}

function isOnlineTrainingSlot(slot: TrainingNodeSlotOut): boolean {
  return (
    slot.purpose === "training" &&
    !slot.revoked &&
    (Boolean(slot.online) ||
      slot.lifecycle_state === "online" ||
      slot.lifecycle_state === "claimable")
  );
}

function makeLocalCandidateKey(
  resourceId: string,
  pluginId: string,
  packageDigest: string,
): string {
  return `${resourceId}::${pluginId}::${packageDigest}`;
}

function formatExecutionModeLabel(mode: string): string {
  if (mode === "container") return "容器";
  if (mode === "local_process") return "本机进程";
  return mode;
}

function pickUniqueLocalCandidate(
  candidates: readonly DiscoveredLocalCandidate[],
  catalogId?: string,
): DiscoveredLocalCandidate | null {
  if (catalogId) {
    const matched = candidates.filter((item) => item.plugin.plugin_id === catalogId);
    if (matched.length === 1) return matched[0];
  }
  if (candidates.length === 1) return candidates[0];
  return null;
}

export interface TrainerContainerOnboardModalProps {
  open: boolean;
  prefill: TrainerContainerOnboardPrefill | null;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onJobCompleted: (trial: TrainerTrialJobOut) => void;
}

export function TrainerContainerOnboardModal({
  open,
  prefill,
  deployerStatus,
  onRefreshStatus,
  onClose,
  onJobCompleted,
}: TrainerContainerOnboardModalProps): ReactNode {
  const idPrefix = useId();
  const notifiedTrialIdRef = useRef<string | null>(null);
  const userTouchedModeRef = useRef(false);
  const userTouchedLocalRef = useRef(false);

  const [trainingNodes, setTrainingNodes] = useState<TrainingNodeOut[]>([]);
  const [loadingNodes, setLoadingNodes] = useState(false);
  const [nodesLoaded, setNodesLoaded] = useState(false);
  const [executionMode, setExecutionMode] = useState<"container" | "local_process">("container");
  const [selectedLocalKey, setSelectedLocalKey] = useState("");
  const [selectedContainerSlot, setSelectedContainerSlot] = useState(AUTO_SLOT_VALUE);
  const [image, setImage] = useState("");
  const [autoEnable, setAutoEnable] = useState(true);
  const [resolvingImage, setResolvingImage] = useState(false);
  const [resolvedMeta, setResolvedMeta] = useState<ResolvePluginImageOut | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeTrial, setActiveTrial] = useState<TrainerTrialJobOut | null>(null);

  const deployerNodes = useMemo(() => resolveDeployerNodes(deployerStatus), [deployerStatus]);
  const selectedDeployerNode = useMemo(
    () =>
      (prefill?.deployment
        ? deployerNodes.find((n) => n.deployment === prefill.deployment)
        : null) ??
      deployerNodes.find((n) => n.available) ??
      deployerNodes[0] ??
      null,
    [deployerNodes, prefill?.deployment],
  );

  const onlineTrainingSlots = useMemo<OnlineTrainingSlotSummary[]>(() => {
    const out: OnlineTrainingSlotSummary[] = [];
    for (const node of trainingNodes) {
      if (node.revoked) continue;
      for (const slot of node.slots) {
        if (!isOnlineTrainingSlot(slot)) continue;
        out.push({
          nodeId: node.node_id,
          host: node.host,
          slot,
          executionModes: slot.execution_modes ?? [],
          discoveredPlugins: slot.discovered_local_plugins ?? [],
        });
      }
    }
    return out;
  }, [trainingNodes]);

  const containerCapableSlots = useMemo(
    () => onlineTrainingSlots.filter((item) => item.executionModes.includes("container")),
    [onlineTrainingSlots],
  );

  const discoveredLocalCandidates = useMemo<DiscoveredLocalCandidate[]>(() => {
    const out: DiscoveredLocalCandidate[] = [];
    for (const entry of onlineTrainingSlots) {
      for (const plugin of entry.discoveredPlugins) {
        out.push({
          key: makeLocalCandidateKey(
            entry.slot.resource_id,
            plugin.plugin_id,
            plugin.package_digest,
          ),
          nodeId: entry.nodeId,
          resourceId: entry.slot.resource_id,
          slotExecutionModes: entry.executionModes,
          plugin,
        });
      }
    }
    return out;
  }, [onlineTrainingSlots]);

  const selectedLocalCandidate = useMemo(
    () => discoveredLocalCandidates.find((item) => item.key === selectedLocalKey) ?? null,
    [discoveredLocalCandidates, selectedLocalKey],
  );

  const loadTrainingNodes = useCallback(async () => {
    setLoadingNodes(true);
    try {
      const list = await adminTrainingNodesApi.listNodes();
      setTrainingNodes(list);
    } catch {
      setTrainingNodes([]);
    } finally {
      setLoadingNodes(false);
      setNodesLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    notifiedTrialIdRef.current = null;
    userTouchedModeRef.current = false;
    userTouchedLocalRef.current = false;
    setErrorMsg(null);
    setSubmitting(false);
    setCancelling(false);
    setActiveTrial(null);
    setResolvedMeta(null);
    setExecutionMode("container");
    setSelectedLocalKey("");
    setSelectedContainerSlot(AUTO_SLOT_VALUE);
    setImage(prefill?.image ?? "");
    setAutoEnable(prefill?.autoEnable ?? true);
    setNodesLoaded(false);
    void loadTrainingNodes();
  }, [open, prefill, loadTrainingNodes]);

  useEffect(() => {
    if (!open || activeTrial) return;

    const localOnlyCandidates = discoveredLocalCandidates.filter(
      (item) =>
        item.slotExecutionModes.includes("local_process") &&
        !item.slotExecutionModes.includes("container"),
    );

    if (!userTouchedModeRef.current) {
      const uniqueLocalOnly = pickUniqueLocalCandidate(localOnlyCandidates, prefill?.catalogId);
      if (uniqueLocalOnly) {
        setExecutionMode("local_process");
        setSelectedLocalKey(uniqueLocalOnly.key);
        setSelectedContainerSlot(AUTO_SLOT_VALUE);
        setImage("");
        setResolvedMeta(null);
        return;
      }

      if (containerCapableSlots.length === 0 && discoveredLocalCandidates.length > 0) {
        setExecutionMode("local_process");
        const uniqueLocal = pickUniqueLocalCandidate(discoveredLocalCandidates, prefill?.catalogId);
        if (uniqueLocal) {
          setSelectedLocalKey(uniqueLocal.key);
        }
        setSelectedContainerSlot(AUTO_SLOT_VALUE);
        setImage("");
        setResolvedMeta(null);
        return;
      }
    }

    if (executionMode === "local_process" && !userTouchedLocalRef.current && !selectedLocalKey) {
      const uniqueLocal = pickUniqueLocalCandidate(discoveredLocalCandidates, prefill?.catalogId);
      if (uniqueLocal) {
        setSelectedLocalKey(uniqueLocal.key);
      }
    }
  }, [
    open,
    activeTrial,
    discoveredLocalCandidates,
    containerCapableSlots.length,
    executionMode,
    selectedLocalKey,
    prefill?.catalogId,
  ]);

  useEffect(() => {
    if (!open || !activeTrial) return;
    if (
      activeTrial.status === "succeeded" ||
      activeTrial.status === "failed" ||
      activeTrial.status === "cancelled"
    ) {
      if (activeTrial.status === "succeeded" && notifiedTrialIdRef.current !== activeTrial.id) {
        notifiedTrialIdRef.current = activeTrial.id;
        onJobCompleted(activeTrial);
      }
      return;
    }

    let cancelled = false;
    const timer = window.setInterval(() => {
      void adminTrainerPluginsApi
        .getTrial(activeTrial.id)
        .then((latest) => {
          if (!cancelled) setActiveTrial(latest);
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, activeTrial, onJobCompleted]);

  const trainerCatalogImages = useMemo(() => {
    const raw = selectedDeployerNode?.catalog_images ?? [];
    return raw.filter(
      (item) => (item.plugin_id ?? "").includes("trainer") || item.repository.includes("trainer"),
    );
  }, [selectedDeployerNode]);

  const handleModeChange = (nextMode: "container" | "local_process") => {
    userTouchedModeRef.current = true;
    userTouchedLocalRef.current = false;
    setExecutionMode(nextMode);
    setErrorMsg(null);
    setResolvedMeta(null);
    setSelectedContainerSlot(AUTO_SLOT_VALUE);
    if (nextMode === "local_process") {
      setImage("");
      const uniqueLocal = pickUniqueLocalCandidate(discoveredLocalCandidates, prefill?.catalogId);
      setSelectedLocalKey(uniqueLocal ? uniqueLocal.key : "");
    } else {
      setSelectedLocalKey("");
      setImage(prefill?.image ?? "");
    }
  };

  const handleResolveImage = async (): Promise<string | null> => {
    const raw = image.trim();
    if (!raw) {
      setErrorMsg("请先输入训练器镜像地址。");
      return null;
    }
    setErrorMsg(null);
    setResolvingImage(true);
    try {
      const resolved = await adminPluginDeploymentsApi.resolveImage({
        image_ref: raw,
        deployment: selectedDeployerNode?.deployment ?? null,
      });
      setImage(resolved.resolved_image);
      setResolvedMeta(resolved);
      return resolved.resolved_image;
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "解析训练器镜像摘要失败，请检查仓库与标签。",
      );
      return null;
    } finally {
      setResolvingImage(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMsg(null);

    if (executionMode === "container") {
      let candidate = image.trim();
      if (!candidate) {
        setErrorMsg("请填写或选择训练器容器镜像。");
        return;
      }
      if (!OCI_DIGEST_RE.test(candidate) && selectedDeployerNode?.available) {
        const resolved = await handleResolveImage();
        if (!resolved) return;
        candidate = resolved;
      }

      setSubmitting(true);
      try {
        const created = await adminTrainerPluginsApi.startTrial({
          execution_mode: "container",
          image: candidate,
          plugin_id: resolvedMeta?.plugin_id ?? null,
          catalog_id: prefill?.catalogId ?? null,
          target_resource_id:
            selectedContainerSlot !== AUTO_SLOT_VALUE ? selectedContainerSlot : null,
          artifact_digest: null,
          auto_enable: autoEnable,
        });
        notifiedTrialIdRef.current = null;
        setActiveTrial(created);
        onRefreshStatus();
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "提交执行器试训任务失败，请检查参数后重试。",
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!selectedLocalCandidate) {
      setErrorMsg("请先选择在线训练节点已发现的本机训练器包。");
      return;
    }

    setSubmitting(true);
    try {
      const created = await adminTrainerPluginsApi.startTrial({
        execution_mode: "local_process",
        plugin_id: selectedLocalCandidate.plugin.plugin_id,
        target_resource_id: selectedLocalCandidate.resourceId,
        artifact_digest: selectedLocalCandidate.plugin.package_digest,
        catalog_id: prefill?.catalogId ?? null,
        auto_enable: autoEnable,
      });
      notifiedTrialIdRef.current = null;
      setActiveTrial(created);
      onRefreshStatus();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "提交执行器试训任务失败，请检查参数后重试。",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelTrial = async () => {
    if (!activeTrial) return;
    setCancelling(true);
    try {
      const updated = await adminTrainerPluginsApi.cancelTrial(activeTrial.id);
      setActiveTrial(updated);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "取消试训任务失败");
    } finally {
      setCancelling(false);
    }
  };

  const handleRetryInPlace = () => {
    if (activeTrial) {
      userTouchedModeRef.current = true;
      setExecutionMode(activeTrial.execution_mode);
      setAutoEnable(activeTrial.auto_enable);
      if (activeTrial.execution_mode === "container") {
        setSelectedLocalKey("");
        setImage(activeTrial.artifact ?? "");
        setSelectedContainerSlot(activeTrial.target_resource_id ?? AUTO_SLOT_VALUE);
      } else {
        setImage("");
        setSelectedContainerSlot(AUTO_SLOT_VALUE);
        const identity = activeTrial.artifact_identity;
        const digest =
          identity && typeof identity.package_digest === "string" ? identity.package_digest : null;
        const resId = activeTrial.target_resource_id ?? activeTrial.resource_id;
        if (resId && activeTrial.plugin_id && digest) {
          userTouchedLocalRef.current = true;
          setSelectedLocalKey(makeLocalCandidateKey(resId, activeTrial.plugin_id, digest));
        } else {
          userTouchedLocalRef.current = false;
          setSelectedLocalKey("");
        }
      }
    }
    notifiedTrialIdRef.current = null;
    setActiveTrial(null);
    setErrorMsg(null);
    void loadTrainingNodes();
  };

  const modeSelectId = `${idPrefix}-mode`;
  const modeHintId = `${idPrefix}-mode-hint`;
  const localSelectId = `${idPrefix}-local-pkg`;
  const localHintId = `${idPrefix}-local-hint`;
  const containerSlotSelectId = `${idPrefix}-container-slot`;
  const containerSlotHintId = `${idPrefix}-container-slot-hint`;
  const catalogImgSelectId = `${idPrefix}-cat-img`;
  const catalogImgHintId = `${idPrefix}-cat-img-hint`;
  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;

  const modalTitle = activeTrial
    ? "训练执行器自动核验进度与结果"
    : prefill?.displayName
      ? `训练器执行器自动核验 · ${prefill.displayName}`
      : "训练器执行器自动核验";

  const trialTerminal =
    activeTrial?.status === "succeeded" ||
    activeTrial?.status === "failed" ||
    activeTrial?.status === "cancelled";

  const activeTrialDigest =
    activeTrial?.artifact_identity &&
    typeof activeTrial.artifact_identity.package_digest === "string"
      ? activeTrial.artifact_identity.package_digest
      : null;

  return (
    <Modal open={open} onClose={onClose} title={modalTitle} width={760}>
      <div className="flex flex-col gap-4">
        {activeTrial ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={
                    activeTrial.status === "succeeded"
                      ? "success"
                      : activeTrial.status === "failed"
                        ? "danger"
                        : activeTrial.status === "cancelled"
                          ? "warning"
                          : "accent"
                  }
                  dot
                >
                  {TRIAL_PHASE_LABELS[activeTrial.phase] ?? activeTrial.phase}
                </Badge>
                <Badge variant={activeTrial.source_tier === "official" ? "accent" : "outline"}>
                  {activeTrial.source_tier === "official" ? "目录已核验官方源" : "第三方来源"}
                </Badge>
                {activeTrial.resource_id && (
                  <span className="font-mono text-xs text-muted-foreground">
                    {activeTrial.resource_id}
                  </span>
                )}
                {activeTrialDigest && (
                  <span className="font-mono text-xs text-muted-foreground">
                    {activeTrialDigest.slice(0, 12)}
                  </span>
                )}
              </div>
              {!trialTerminal && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={cancelling || activeTrial.cancel_requested}
                  onClick={() => void handleCancelTrial()}
                >
                  {activeTrial.cancel_requested ? "正在取消…" : "取消试训"}
                </Button>
              )}
            </div>

            {activeTrial.trial_evidence && (
              <dl className="m-0 grid grid-cols-3 gap-3 border-t border-border pt-3 text-xs max-sm:grid-cols-1">
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">协议与事件数</dt>
                  <dd className="m-0 font-sans tabular-nums text-foreground">
                    <span className="font-mono">yoao-trainer/v1</span> ·{" "}
                    {activeTrial.trial_evidence.events_count} 条事件
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">已核验权重产物</dt>
                  <dd className="m-0 font-sans tabular-nums text-foreground">
                    {activeTrial.trial_evidence.weights.length} 项（摘要与字节数已校验）
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-muted-foreground">发布隔离门禁</dt>
                  <dd className="m-0 text-status-success">试训产物未发布至模型列表</dd>
                </div>
              </dl>
            )}

            {activeTrial.result_plugin && (
              <p className="m-0 border-t border-border pt-3 text-xs text-muted-foreground">
                训练器{" "}
                <span className="font-mono text-foreground">
                  {activeTrial.result_plugin.plugin_id}
                </span>{" "}
                当前状态：
                <span className="font-medium text-foreground">
                  {activeTrial.result_plugin.status === "enabled"
                    ? "已自动启用"
                    : "已通过试训待超级管理员审批启用"}
                </span>
              </p>
            )}

            {activeTrial.error_message && (
              <div
                role="alert"
                className="rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {activeTrial.error_message}
              </div>
            )}

            {activeTrial.logs.length > 0 && (
              <pre className="m-0 max-h-48 overflow-auto border-t border-border pt-2 font-mono text-xs text-muted-foreground">
                {activeTrial.logs.join("\n")}
              </pre>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              {(activeTrial.status === "failed" || activeTrial.status === "cancelled") && (
                <Button type="button" size="sm" variant="primary" onClick={handleRetryInPlace}>
                  原地重试试训
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant={activeTrial.status === "succeeded" ? "primary" : "ghost"}
                onClick={onClose}
              >
                {activeTrial.status === "succeeded" ? "完成" : "关闭"}
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <TrainingNodeSetupPanel
              selectedDeployerNode={selectedDeployerNode}
              externalNodes={trainingNodes}
              externalLoading={loadingNodes || !nodesLoaded}
              onNodesChange={setTrainingNodes}
            />

            <div className="flex flex-col gap-1.5 border-b border-border pb-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">在线训练槽与实时发现能力</span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={loadingNodes}
                  onClick={() => void loadTrainingNodes()}
                >
                  {loadingNodes ? <Spinner className="size-3.5" /> : <RefreshCw size={12} />}
                  刷新发现状态
                </Button>
              </div>
              {loadingNodes ? (
                <div className="flex items-center gap-2 text-muted-foreground">
                  <Spinner className="size-3.5" />
                  <span>正在读取在线训练槽…</span>
                </div>
              ) : onlineTrainingSlots.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {onlineTrainingSlots.map((entry) => (
                    <div
                      key={entry.slot.slot_id}
                      className="flex flex-wrap items-center gap-2 text-muted-foreground"
                    >
                      <span className="font-mono text-foreground">{entry.slot.resource_id}</span>
                      {entry.executionModes.map((mode) => (
                        <Badge key={mode} variant="outline">
                          {formatExecutionModeLabel(mode)}
                        </Badge>
                      ))}
                      {entry.discoveredPlugins.length > 0 && (
                        <Badge variant="accent">
                          <span className="font-sans tabular-nums">
                            已发现 {entry.discoveredPlugins.length} 个本机训练器
                          </span>
                        </Badge>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="m-0 text-muted-foreground">
                  当前暂无在线训练槽；请先展开上方训练节点面板完成配置并等待执行器上线。
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={modeSelectId} className="text-xs font-medium text-foreground">
                训练器交付方式
              </label>
              <Select
                id={modeSelectId}
                label="训练器交付方式"
                className="w-full"
                value={executionMode}
                aria-describedby={modeHintId}
                onValueChange={(next) => {
                  handleModeChange(next === "local_process" ? "local_process" : "container");
                }}
                items={[
                  { value: "local_process", label: "本机已发现训练器包（无需 Docker）" },
                  { value: "container", label: "容器镜像" },
                ]}
              />
              <span id={modeHintId} className="text-xs text-muted-foreground">
                由在线训练执行器统一自动运行 <span className="font-mono">describe</span>、
                <span className="font-mono">validate-config</span>{" "}
                与固定样本试训核验，无需手工登记清单或上传资格报告，且不会自动发起正式训练。
              </span>
            </div>

            {executionMode === "local_process" && (
              <div className="flex flex-col gap-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor={localSelectId} className="text-xs font-medium text-foreground">
                    在线节点已发现的本机训练器包
                  </label>
                  {discoveredLocalCandidates.length > 0 ? (
                    <Select
                      id={localSelectId}
                      label="在线节点已发现的本机训练器包"
                      className="w-full"
                      placeholder="请选择在线执行器已发现的本机训练器包"
                      aria-describedby={localHintId}
                      value={selectedLocalKey || null}
                      onValueChange={(next) => {
                        userTouchedLocalRef.current = true;
                        setSelectedLocalKey(next);
                        setErrorMsg(null);
                      }}
                      items={discoveredLocalCandidates.map((item) => ({
                        value: item.key,
                        label: `${item.plugin.plugin_id}${item.plugin.version ? ` v${item.plugin.version}` : ""} · ${item.resourceId} · ${item.plugin.package_digest.slice(0, 12)}`,
                      }))}
                    />
                  ) : (
                    <div
                      id={localSelectId}
                      className="border-t border-border/60 pt-2 text-xs text-muted-foreground"
                    >
                      在线训练槽暂未上报已发现的本机训练器包。请确认执行器扫描目录已部署合法训练器包后点击「刷新发现状态」。
                    </div>
                  )}
                  <span id={localHintId} className="text-xs text-muted-foreground">
                    仅展示当前在线训练槽实时发现并校验过摘要的本机训练器包；提交时自动锁定节点槽位与{" "}
                    <span className="font-mono">package_digest</span>，无需手工输入宿主机路径。
                  </span>
                </div>

                {selectedLocalCandidate && (
                  <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border/60 pt-2.5 text-xs max-sm:grid-cols-1">
                    <div className="flex flex-col gap-0.5">
                      <dt className="text-muted-foreground">目标训练槽</dt>
                      <dd className="m-0 font-mono text-foreground">
                        {selectedLocalCandidate.resourceId}
                      </dd>
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <dt className="text-muted-foreground">锁定包摘要 (package_digest)</dt>
                      <dd className="m-0 font-mono text-foreground">
                        {selectedLocalCandidate.plugin.package_digest.slice(0, 12)}…
                      </dd>
                    </div>
                    {selectedLocalCandidate.plugin.entrypoint &&
                      selectedLocalCandidate.plugin.entrypoint.length > 0 && (
                        <div className="col-span-2 flex flex-col gap-0.5 max-sm:col-span-1">
                          <dt className="text-muted-foreground">执行入口</dt>
                          <dd className="m-0 break-all font-mono text-foreground">
                            {selectedLocalCandidate.plugin.entrypoint.join(" ")}
                          </dd>
                        </div>
                      )}
                  </dl>
                )}
              </div>
            )}

            {executionMode === "container" && containerCapableSlots.length > 0 && (
              <div className="flex flex-col gap-1">
                <label
                  htmlFor={containerSlotSelectId}
                  className="text-xs font-medium text-foreground"
                >
                  目标训练槽（选填）
                </label>
                <Select
                  id={containerSlotSelectId}
                  label="目标训练槽（选填）"
                  className="w-full"
                  aria-describedby={containerSlotHintId}
                  value={selectedContainerSlot}
                  onValueChange={(next) => {
                    setSelectedContainerSlot(next);
                    setErrorMsg(null);
                  }}
                  items={[
                    { value: AUTO_SLOT_VALUE, label: "自动分配（任意支持容器的在线训练槽）" },
                    ...containerCapableSlots.map((entry) => ({
                      value: entry.slot.resource_id,
                      label: entry.slot.resource_id,
                    })),
                  ]}
                />
                <span id={containerSlotHintId} className="text-xs text-muted-foreground">
                  可指定执行试训的在线容器训练槽，或由平台自动分配。
                </span>
              </div>
            )}

            {executionMode === "container" && trainerCatalogImages.length > 0 && (
              <div className="flex flex-col gap-1">
                <label htmlFor={catalogImgSelectId} className="text-xs font-medium text-foreground">
                  已有训练器镜像
                </label>
                <Select
                  id={catalogImgSelectId}
                  label="已有训练器镜像"
                  className="w-full"
                  placeholder="选择本地已缓存的训练器镜像"
                  aria-describedby={catalogImgHintId}
                  value={trainerCatalogImages.some((o) => o.image === image) ? image : null}
                  onValueChange={(next) => {
                    setImage(next);
                    setErrorMsg(null);
                  }}
                  items={trainerCatalogImages.map((item) => ({
                    value: item.image,
                    label: item.repo_tag ?? item.repository,
                  }))}
                />
                <span id={catalogImgHintId} className="text-xs text-muted-foreground">
                  选择后将自动填入不可变摘要引用。
                </span>
              </div>
            )}

            {executionMode === "container" && (
              <div className="flex flex-col gap-1">
                <label htmlFor={imageId} className="text-xs font-medium text-foreground">
                  训练器镜像引用
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id={imageId}
                    value={image}
                    onChange={(e) => {
                      setImage(e.target.value);
                      setResolvedMeta(null);
                    }}
                    placeholder="ghcr.io/yoao-labs/trainer-libreyolo@sha256:..."
                    aria-describedby={imageHintId}
                    className="min-w-0 flex-1 font-mono"
                    required
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={resolvingImage || !image.trim()}
                    onClick={() => void handleResolveImage()}
                  >
                    {resolvingImage ? <Spinner className="size-3.5" /> : <Search size={13} />}
                    {resolvingImage ? "解析中…" : "解析摘要"}
                  </Button>
                </div>
                <span id={imageHintId} className="text-xs text-muted-foreground">
                  支持输入标签自动锁定 <span className="font-mono">@sha256</span>{" "}
                  不可变摘要；试训全程强制 <span className="font-mono">--network=none</span>{" "}
                  断网与只读样本挂载。
                </span>
              </div>
            )}

            {executionMode === "container" && resolvedMeta && (
              <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2 text-xs">
                <Badge variant="success" dot>
                  摘要已锁定
                </Badge>
                {resolvedMeta.plugin_id && (
                  <span className="font-mono font-medium text-foreground">
                    {resolvedMeta.plugin_id}
                  </span>
                )}
                <span className="font-mono text-muted-foreground">
                  {resolvedMeta.digest.slice(0, 20)}...
                </span>
              </div>
            )}

            <div className="flex flex-col gap-1.5 border-t border-border pt-3">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox checked={autoEnable} onCheckedChange={(v) => setAutoEnable(Boolean(v))} />
                <span>试训通过后自动启用（LAN 策略生效；严格档仍需超级管理员显式批准）</span>
              </label>
              <p className="m-0 text-xs text-muted-foreground">
                点击核验后仅在执行器上运行单次 <span className="font-mono">describe</span> +{" "}
                <span className="font-mono">validate-config</span> + 固定样本试训，校验{" "}
                <span className="font-mono">TrainEventV1</span>、
                <span className="font-mono">TrainReceiptV1</span>{" "}
                与权重摘要；不会自动启动正式训练，且试训产物绝不进入模型列表。
              </p>
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {errorMsg}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button type="button" size="sm" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={
                  submitting ||
                  resolvingImage ||
                  (executionMode === "local_process" && !selectedLocalCandidate)
                }
              >
                {submitting ? "提交中…" : "发起执行器自动核验"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
