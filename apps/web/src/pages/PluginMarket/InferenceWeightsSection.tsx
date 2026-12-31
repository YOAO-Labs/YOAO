import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  adminInferencePluginsApi,
  type PluginAssetApprovalUpdate,
} from "@/api/adminInferencePlugins";
import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
  type PluginDeployJobOut,
  type PrepareInferenceWeights,
} from "@/api/adminPluginDeployments";
import {
  adminRemoteNodesApi,
  adminRemoteNodesListQueryKey,
  findPairedRemoteNodeForTarget,
} from "@/api/adminRemoteNodes";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Button } from "@/components/ui/Button";

import {
  formatAssetBytes,
  reviewWeights,
  selectionKeyString,
  weightOwner,
  type WeightPlan,
  type WeightSubmission,
} from "./inferenceWeights";
import type { InstalledPluginEntry } from "./pluginMarketTypes";

type RequestState =
  | { kind: "editing" }
  | { kind: "submitting" }
  | WeightSubmission
  | { kind: "succeeded"; id: string; assetRevision: number; downloaded: number; cacheHits: number };

interface Props {
  entry: Extract<InstalledPluginEntry, { extensionPoint: "inference" }>;
  plan: WeightPlan;
  canWrite: boolean;
  onRefresh?: () => void;
  onSuccess: () => void;
}

export function InferenceWeightsSection({ entry, plan, canWrite, onRefresh, onSuccess }: Props) {
  const { primaryId, revision } = entry;
  const [request, setRequest] = useState<RequestState>({ kind: "editing" });
  const status = useQuery({
    queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
    queryFn: adminPluginDeploymentsApi.getStatus,
    retry: false,
  });
  const owner = weightOwner(status.data, primaryId);
  const remoteNodesQuery = useQuery({
    queryKey: adminRemoteNodesListQueryKey(false),
    queryFn: ({ signal }) => adminRemoteNodesApi.listNodes(false, signal),
    enabled: Boolean(owner?.ssh),
    staleTime: 15_000,
    retry: false,
  });
  const pairedRemoteNode = useMemo(() => {
    if (!owner?.ssh) return null;
    return findPairedRemoteNodeForTarget(remoteNodesQuery.data?.items ?? [], owner.ssh);
  }, [owner?.ssh, remoteNodesQuery.data?.items]);
  const resolvedRemoteNodeId = owner?.ssh?.remote_node_id ?? pairedRemoteNode?.id ?? null;
  const missingPairedRemoteNode =
    Boolean(owner?.ssh) && !remoteNodesQuery.isPending && !resolvedRemoteNodeId;
  const host = owner?.ssh?.ssh_host ?? owner?.node.endpoint_host ?? owner?.node.hostname;
  const running = status.data?.jobs.find(
    (job) =>
      (job.status === "queued" || job.status === "running") &&
      job.request_summary?.installation_id === primaryId &&
      (job.action === "prepare_inference_weights" ||
        (job.action === "manage_inference_ssh" &&
          job.request_summary.operation === "prepare_weights")),
  );
  const jobId =
    request.kind === "tracking" ? request.id : request.kind === "editing" ? running?.id : undefined;
  const assets = useQuery({
    queryKey: [
      "admin",
      "inference-weights",
      primaryId,
      revision,
      request.kind === "succeeded" ? request.id : null,
    ],
    queryFn: () => adminInferencePluginsApi.getAssets(primaryId),
    enabled: !jobId && request.kind !== "failed",
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const decision = assets.data?.decision;
  const stale =
    decision &&
    (decision.descriptor.asset_manifest_sha256 !==
      entry.raw.installation.manifest.asset_manifest_sha256 ||
      (request.kind === "succeeded" &&
        (assets.data?.revision !== request.assetRevision ||
          decision.weight_job_id !== request.id)));
  const unavailable =
    status.isError ||
    !owner ||
    !owner.node.available ||
    owner.node.requires_inspection ||
    !!owner.node.active_job_id ||
    !!owner.ssh?.pending_start_job_id ||
    missingPairedRemoteNode;
  const busy = request.kind === "submitting";
  const active = entry.rawStatus === "active";
  const editable =
    !busy &&
    canWrite &&
    active &&
    !unavailable &&
    !status.isFetching &&
    !assets.isFetching &&
    !(owner?.ssh && remoteNodesQuery.isFetching);

  async function prepare(weights: PrepareInferenceWeights) {
    if (!editable || !owner) return;
    const { node, ssh } = owner;
    setRequest({ kind: "submitting" });
    try {
      const job = ssh
        ? await (async () => {
            if (!resolvedRemoteNodeId) {
              throw new Error("该远端实例对应的节点未配对或指纹已变化，请先重新配对后再操作。");
            }
            return adminPluginDeploymentsApi.submitJob({
              action: "manage_inference_ssh",
              expected_deployment: node.deployment,
              expected_runner_id: node.runner_id,
              manage_ssh: {
                installation_id: primaryId,
                expected_revision: revision,
                remote_node_id: resolvedRemoteNodeId,
                runtime_mode: ssh.runtime_mode,
                operation: "prepare_weights",
                weights,
              },
            });
          })()
        : await adminPluginDeploymentsApi.submitJob({
            action: "prepare_inference_weights",
            expected_deployment: node.deployment,
            expected_runner_id: node.runner_id,
            manage_inference: { installation_id: primaryId, expected_revision: revision, weights },
          });
      setRequest({ kind: "tracking", id: job.id });
    } catch (error) {
      setRequest({
        kind: "failed",
        message: error instanceof Error ? error.message : "提交权重任务失败",
      });
    }
  }

  return (
    <section className="flex flex-col gap-2.5 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold text-foreground">模型权重</h3>
        {!jobId && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy || assets.isFetching || status.isFetching}
            onClick={() => {
              setRequest({ kind: "editing" });
              void assets.refetch();
              void status.refetch();
              onRefresh?.();
            }}
          >
            刷新权重状态
          </Button>
        )}
      </div>
      {owner && (
        <p className="m-0 break-words text-xs text-muted-foreground">
          目标节点：{owner.node.deployment}
          {host && ` · ${host}`}
          {owner.ssh && `:${owner.ssh.host_port}（SSH 受管）`} · 实例 {primaryId.slice(0, 8)}
        </p>
      )}
      {jobId ? (
        <WeightJob
          key={jobId}
          id={jobId}
          onSettled={(job) => {
            void status.refetch();
            const { asset_revision, downloaded, cache_hits } = job.result ?? {};
            if (
              job.status === "succeeded" &&
              !job.requires_inspection &&
              typeof asset_revision === "number" &&
              typeof downloaded === "number" &&
              typeof cache_hits === "number"
            ) {
              setRequest({
                kind: "succeeded",
                id: job.id,
                assetRevision: asset_revision,
                downloaded,
                cacheHits: cache_hits,
              });
              onSuccess();
            } else {
              setRequest({
                kind: "failed",
                message: job.error || "权重任务未完成，请核查目标节点。",
              });
            }
          }}
        />
      ) : request.kind === "failed" ? (
        <p role="alert" className="m-0 text-sm text-status-danger">
          {request.message} 请刷新权重状态后重新选择。
        </p>
      ) : assets.isError ? (
        <p role="alert" className="m-0 text-sm text-status-danger">
          读取权重状态失败：{assets.error.message}
        </p>
      ) : assets.isPending ? (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          正在读取权重状态…
        </p>
      ) : !decision || stale ? (
        <p role="alert" className="m-0 text-sm text-status-caution">
          当前实例尚无匹配的权重清单，请刷新权重状态。
        </p>
      ) : (
        <>
          {request.kind === "succeeded" && (
            <p role="status" className="m-0 text-sm text-status-positive">
              {decision.approved.length === 0
                ? "已撤销全部模型授权，已下载的文件仍保留。"
                : `已授权 ${decision.approved.length} 个组合。新下载 ${request.downloaded} 个文件，复用缓存 ${request.cacheHits} 个。`}
            </p>
          )}
          <WeightForm
            key={`${assets.data.revision}:${decision.descriptor_sha256}`}
            decision={decision}
            assetRevision={assets.data.revision}
            plan={plan}
            editable={editable}
            submitting={request.kind === "submitting"}
            prepare={prepare}
          />
          {!active ? (
            <p className="m-0 text-xs text-muted-foreground">
              {entry.rawStatus === "disabled"
                ? "请先在实例列表中启动服务，再更新模型授权。"
                : "仅运行中的实例可以更新模型授权。"}
            </p>
          ) : (
            !status.isPending &&
            unavailable && (
              <p role="alert" className="m-0 text-xs text-status-caution">
                {missingPairedRemoteNode
                  ? "该远端实例对应的节点未配对或指纹已变化，请先重新配对后再操作。"
                  : status.error?.message ||
                    owner?.node.reason ||
                    "无法确认唯一可用的在线管理节点，请检查节点状态后刷新。"}
              </p>
            )
          )}
        </>
      )}
    </section>
  );
}

function WeightJob({
  id,
  onSettled,
}: {
  id: string;
  onSettled: (job: PluginDeployJobOut) => void;
}) {
  const query = useQuery({
    queryKey: ["admin", "plugin-deployments", "job", id],
    queryFn: () => adminPluginDeploymentsApi.readJob(id),
    retry: false,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return query.state.error || (status !== "queued" && status !== "running") ? false : 1000;
    },
  });
  const job = query.data;
  useEffect(() => {
    if (job && job.status !== "queued" && job.status !== "running") onSettled(job);
  }, [job, onSettled]);
  if (query.isError) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 text-xs text-status-danger"
      >
        无法确认权重任务结果：{query.error.message}
        <Button type="button" size="sm" onClick={() => void query.refetch()}>
          重新查询进度
        </Button>
      </div>
    );
  }
  return (
    <p role="status" className="m-0 text-sm text-muted-foreground">
      {job?.status === "running" ? "正在准备权重…" : "权重任务排队中…"}{" "}
      {job?.events[job.events.length - 1]?.message}
    </p>
  );
}

const modelLabels: Record<string, string> = {
  "ocr-det": "文本检测",
  "ocr-rec": "文本行识别",
  "ocr-e2e": "整图文字识别",
  detect: "目标检测",
  segment: "实例分割",
};

function WeightForm({
  decision,
  assetRevision,
  plan,
  editable,
  submitting,
  prepare,
}: {
  decision: PluginAssetApprovalUpdate;
  assetRevision: number;
  plan: WeightPlan;
  editable: boolean;
  submitting: boolean;
  prepare: (weights: PrepareInferenceWeights) => Promise<void>;
}) {
  const [selected, setSelected] = useState(
    () =>
      new Set(
        decision.approved.map(({ model_id, variants }) => selectionKeyString(model_id, variants)),
      ),
  );
  const [consent, setConsent] = useState(false);
  const review = useMemo(() => reviewWeights(plan, decision, selected), [plan, decision, selected]);
  const revoke = !selected.size && decision.approved.length > 0;
  const canSubmit =
    editable && !review.blocked.length && (revoke || (selected.size > 0 && consent));
  return (
    <>
      <p className="m-0 text-xs text-muted-foreground">
        仅勾选的模型组合可用于推理。提交后将替换本实例的授权，取消勾选不会删除已下载的文件。
      </p>
      <div className="grid max-h-56 gap-x-4 gap-y-2 overflow-y-auto border-y border-border py-2 sm:grid-cols-2">
        {decision.descriptor.selections.map(({ model_id, variants, assets }) => {
          const key = selectionKeyString(model_id, variants);
          const known = Object.prototype.hasOwnProperty.call(modelLabels, model_id);
          const label = [
            known ? modelLabels[model_id] : model_id,
            ...Object.entries(variants).map(([name, value]) =>
              known && ["version", "series", "size", "lang"].includes(name)
                ? value
                : `${name}=${value}`,
            ),
          ].join(" · ");
          return (
            <label key={key} className="flex min-w-0 cursor-pointer items-start gap-2 text-sm">
              <Checkbox
                className="mt-0.5"
                aria-label={label}
                checked={selected.has(key)}
                disabled={!editable}
                onCheckedChange={(checked) => {
                  const next = new Set(selected);
                  if (checked === true) next.add(key);
                  else next.delete(key);
                  setSelected(next);
                  setConsent(false);
                }}
              />
              <span className="min-w-0 break-words">
                {label}
                <span className="block text-xs tabular-nums text-muted-foreground">
                  {assets.length} 个文件 ·{" "}
                  {formatAssetBytes(assets.reduce((sum, file) => sum + file.size_bytes, 0))}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
        已授权 {decision.approved.length} 个组合 · 本次已选 {selected.size} 个
        {selected.size > 0 && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={() => {
              setSelected(new Set());
              setConsent(false);
            }}
          >
            清空选择
          </Button>
        )}
      </div>
      {review.files.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer font-medium tabular-nums">
            文件明细（已去重） · {review.localOnly ? "待本地核验" : "预计下载"}{" "}
            {review.missingCount} 个（
            {formatAssetBytes(review.missingBytes)}） · 已有{" "}
            {review.files.length - review.missingCount} 个（{formatAssetBytes(review.presentBytes)}
            ）
          </summary>
          <ul className="m-0 mt-2 flex list-none flex-col gap-2 p-0">
            {review.files.map(({ asset, weight, present }) => (
              <li key={asset.path} className="break-all text-muted-foreground">
                <span className="font-mono text-foreground">{asset.path}</span> ·{" "}
                {present ? "已有" : "优先复用节点缓存"} · {formatAssetBytes(asset.size_bytes)} ·{" "}
                {weight?.license} {weight && !weight.redistributable && "· 不可再分发"}
                <span className="block font-mono">SHA-256 {asset.sha256}</span>
                {weight && <span className="block">来源：{weight.source_url}</span>}
                {weight?.acquisition_instructions}
              </li>
            ))}
          </ul>
        </details>
      )}
      {review.blocked.length > 0 ? (
        <p role="alert" className="m-0 break-words text-sm text-status-danger">
          文件信息不匹配或许可范围不受支持：{review.blocked.join("、")}。请取消选择相关组合。
        </p>
      ) : selected.size > 0 ? (
        <>
          {review.restricted && (
            <p className="m-0 text-xs text-status-caution">
              所选权重包含不可再分发的文件，仅可在授权范围内使用。
            </p>
          )}
          {review.localOnly && (
            <p className="m-0 text-xs text-muted-foreground">
              仅核验目标节点上的授权文件，不会自动下载。若节点没有缓存，请按文件明细将权重放到实例的
              data/models 目录。
            </p>
          )}
          {review.licenses.includes("AGPL-3.0-only") && (
            <p className="m-0 text-xs text-muted-foreground">
              使用前请核实用途是否符合{" "}
              <a
                className="underline"
                href="https://www.gnu.org/licenses/agpl-3.0.html"
                target="_blank"
                rel="noopener noreferrer"
              >
                AGPL-3.0-only
              </a>{" "}
              的要求。
            </p>
          )}
          {review.terms.map((term) => (
            <p key={term} className="m-0 break-words text-xs text-muted-foreground">
              许可条款：
              {term.startsWith("https://") ? (
                <a
                  className="break-all underline"
                  href={term}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {term}
                </a>
              ) : (
                term
              )}
            </p>
          ))}
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={consent}
              disabled={!editable}
              data-agent-confirm="确认接受所选模型的许可条款并有权使用这些权重"
              onCheckedChange={(checked) => setConsent(checked === true)}
            />
            我已阅读并接受所选模型的许可条款
            {review.licenses.length > 0 && `（${review.licenses.join("、")}）`}
            ，并确认有权使用这些权重。
          </label>
        </>
      ) : revoke ? (
        <p className="m-0 text-xs text-status-caution">
          撤销后，此实例将不能使用任何模型组合进行推理。
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          variant={revoke ? "danger" : "primary"}
          disabled={!canSubmit}
          data-agent-confirm={
            revoke
              ? "撤销此实例的全部模型授权"
              : review.localOnly
                ? "核验节点已有的权重并更新模型授权"
                : "更新此实例的模型授权并按需下载权重"
          }
          onClick={() => {
            if (!canSubmit) return;
            setConsent(false);
            void prepare({
              expected_asset_revision: assetRevision,
              descriptor_sha256: decision.descriptor_sha256,
              approved: review.approved,
              accepted_licenses: review.licenses,
            });
          }}
        >
          {submitting
            ? "提交中…"
            : revoke
              ? "撤销全部授权"
              : review.localOnly
                ? "核验并授权"
                : review.missingCount
                  ? "下载并授权"
                  : "更新模型授权"}
        </Button>
      </div>
    </>
  );
}
