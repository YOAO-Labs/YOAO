import { Search } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  resolveDeployerNodes,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type ResolvePluginImageOut,
} from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi, type TrainerTrialJobOut } from "@/api/adminTrainerPlugins";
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

function toSyntheticCompletedJob(trial: TrainerTrialJobOut): PluginDeployJobOut {
  const phase: PluginDeployJobOut["phase"] =
    trial.status === "succeeded" ? "complete" : "qualifying";
  return {
    id: trial.id,
    action: "onboard_trainer_container",
    deployment: trial.resource_id ?? "training-executor",
    status: trial.status === "succeeded" ? "succeeded" : "failed",
    phase,
    created_at: trial.created_at,
    updated_at: trial.updated_at,
    request_summary: {
      execution_mode: trial.execution_mode,
      image: trial.artifact,
      package_path: trial.package_path,
      source_tier: trial.source_tier,
      auto_enable: trial.auto_enable,
    },
    events: [],
    logs: [],
    error: trial.error_message,
    result: {
      plugin_id: trial.result_plugin?.plugin_id ?? trial.plugin_id,
      status: trial.result_plugin?.status ?? null,
      trial_published: false,
    },
    requires_inspection: false,
  };
}

export interface TrainerContainerOnboardModalProps {
  open: boolean;
  prefill: TrainerContainerOnboardPrefill | null;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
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

  const [executionMode, setExecutionMode] = useState<"container" | "local_process">("container");
  const [image, setImage] = useState("");
  const [packagePath, setPackagePath] = useState("");
  const [autoEnable, setAutoEnable] = useState(true);
  const [resolvingImage, setResolvingImage] = useState(false);
  const [resolvedMeta, setResolvedMeta] = useState<ResolvePluginImageOut | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeTrial, setActiveTrial] = useState<TrainerTrialJobOut | null>(null);

  const nodes = useMemo(() => resolveDeployerNodes(deployerStatus), [deployerStatus]);
  const selectedNode = useMemo(
    () =>
      (prefill?.deployment ? nodes.find((n) => n.deployment === prefill.deployment) : null) ??
      nodes.find((n) => n.available) ??
      nodes[0] ??
      null,
    [nodes, prefill?.deployment],
  );

  useEffect(() => {
    if (!open) return;
    notifiedTrialIdRef.current = null;
    setErrorMsg(null);
    setSubmitting(false);
    setCancelling(false);
    setActiveTrial(null);
    setResolvedMeta(null);
    setExecutionMode("container");
    setImage(prefill?.image ?? "");
    setPackagePath("");
    setAutoEnable(prefill?.autoEnable ?? true);
  }, [open, prefill]);

  useEffect(() => {
    if (!open || !activeTrial) return;
    if (
      activeTrial.status === "succeeded" ||
      activeTrial.status === "failed" ||
      activeTrial.status === "cancelled"
    ) {
      if (activeTrial.status === "succeeded" && notifiedTrialIdRef.current !== activeTrial.id) {
        notifiedTrialIdRef.current = activeTrial.id;
        onJobCompleted(toSyntheticCompletedJob(activeTrial));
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
    const raw = selectedNode?.catalog_images ?? [];
    return raw.filter(
      (item) => (item.plugin_id ?? "").includes("trainer") || item.repository.includes("trainer"),
    );
  }, [selectedNode]);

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
        deployment: selectedNode?.deployment ?? null,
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

    let finalImage: string | null = null;
    let finalPackagePath: string | null = null;
    if (executionMode === "container") {
      let candidate = image.trim();
      if (!candidate) {
        setErrorMsg("请填写或选择训练器容器镜像。");
        return;
      }
      if (!OCI_DIGEST_RE.test(candidate) && selectedNode?.available) {
        const resolved = await handleResolveImage();
        if (!resolved) return;
        candidate = resolved;
      }
      finalImage = candidate;
    } else {
      const trimmedPkg = packagePath.trim();
      if (!trimmedPkg) {
        setErrorMsg("请填写可信训练器包在训练节点上的绝对目录路径。");
        return;
      }
      finalPackagePath = trimmedPkg;
    }

    setSubmitting(true);
    try {
      const created = await adminTrainerPluginsApi.startTrial({
        execution_mode: executionMode,
        image: finalImage,
        package_path: finalPackagePath,
        plugin_id: resolvedMeta?.plugin_id ?? null,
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
      setExecutionMode(activeTrial.execution_mode);
      if (activeTrial.artifact) setImage(activeTrial.artifact);
      if (activeTrial.package_path) setPackagePath(activeTrial.package_path);
      setAutoEnable(activeTrial.auto_enable);
    }
    notifiedTrialIdRef.current = null;
    setActiveTrial(null);
    setErrorMsg(null);
  };

  const modeSelectId = `${idPrefix}-mode`;
  const modeHintId = `${idPrefix}-mode-hint`;
  const catalogImgSelectId = `${idPrefix}-cat-img`;
  const catalogImgHintId = `${idPrefix}-cat-img-hint`;
  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;
  const pkgPathId = `${idPrefix}-pkg-path`;
  const pkgHintId = `${idPrefix}-pkg-hint`;

  const modalTitle = activeTrial
    ? "训练执行器试训进度与结果"
    : prefill?.displayName
      ? `训练器试训接入 · ${prefill.displayName}`
      : "训练器试训接入";

  const trialTerminal =
    activeTrial?.status === "succeeded" ||
    activeTrial?.status === "failed" ||
    activeTrial?.status === "cancelled";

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
            <TrainingNodeSetupPanel selectedDeployerNode={selectedNode} />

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
                  const mode = next === "local_process" ? "local_process" : "container";
                  setExecutionMode(mode);
                  setErrorMsg(null);
                }}
                items={[
                  { value: "container", label: "容器镜像" },
                  { value: "local_process", label: "可信本地包" },
                ]}
              />
              <span id={modeHintId} className="text-xs text-muted-foreground">
                试训由在线训练执行器统一领取并运行{" "}
                <span className="font-mono">yoao-trainer/v1</span> 标准协议（
                <span className="font-mono">validate-config</span> 与{" "}
                <span className="font-mono">train --spec --output</span>
                ）。来源信任由已验证官方目录与节点白名单决定，无需手工填写来源或资格报告。
              </span>
            </div>

            {executionMode === "local_process" && (
              <div className="flex flex-col gap-1">
                <label htmlFor={pkgPathId} className="text-xs font-medium text-foreground">
                  可信训练器包目录
                </label>
                <Input
                  id={pkgPathId}
                  value={packagePath}
                  onChange={(e) => setPackagePath(e.target.value)}
                  placeholder="/opt/yoao-trainers/libreyolo"
                  aria-describedby={pkgHintId}
                  className="font-mono"
                  required
                />
                <span id={pkgHintId} className="text-xs text-muted-foreground">
                  须位于训练执行器宿主机的白名单目录内；执行器将校验{" "}
                  <span className="font-mono">yoao-plugin.json</span>{" "}
                  入口并在受限进程组中完成单次试训与完整进程树回收。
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
                每次接入最多运行 1 次试训，校验 <span className="font-mono">TrainEventV1</span>、
                <span className="font-mono">TrainReceiptV1</span>{" "}
                与权重/检查点摘要；试训产物绝不进入正式模型列表。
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
                disabled={submitting || resolvingImage}
              >
                {submitting ? "提交中…" : "发起执行器试训接入"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
