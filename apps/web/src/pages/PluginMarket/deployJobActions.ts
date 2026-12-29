import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOY_JOBS_QUERY_KEY,
  PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type PluginDeployJobSummaryOut,
  type PluginDeployJobsPruneIn,
} from "@/api/adminPluginDeployments";
import { ApiError } from "@/api/client";
import { useToastStore } from "@/components/ui/Toast";

import { describeJobInspection } from "./deployerDomain";

type DeployJob = PluginDeployJobOut | PluginDeployJobSummaryOut;
type TerminalStatus = NonNullable<PluginDeployJobsPruneIn["statuses"]>[number];

export function canDeleteDeployJob<T extends DeployJob>(
  job: T,
): job is T & { status: TerminalStatus } {
  return (
    job.can_delete !== false &&
    !job.requires_inspection &&
    (job.status === "succeeded" || job.status === "failed" || job.status === "interrupted")
  );
}

export function canRetryDeployJob(job: DeployJob, status?: PluginDeployerStatusOut | null) {
  if (
    job.requires_inspection ||
    (job.status !== "failed" && job.status !== "interrupted") ||
    !job.request_summary
  ) {
    return false;
  }
  const blocked = status?.nodes?.length
    ? status.nodes.some((node) => node.deployment === job.deployment && node.requires_inspection)
    : status?.deployment === job.deployment && status.requires_inspection;
  return (
    !blocked &&
    (job.action === "deploy_inference_container" ||
      job.action === "deploy_inference_uv" ||
      job.action === "deploy_inference_ssh" ||
      job.action === "build_plugin_image")
  );
}

export function inferenceInstallationUrl(installationId: string) {
  return `/plugins?tab=governance&detail=inference:${encodeURIComponent(installationId)}`;
}

function pendingSshInstallation(job: DeployJob, status?: PluginDeployerStatusOut) {
  for (const node of status?.nodes ?? []) {
    if (node.deployment !== job.deployment) continue;
    const target = node.ssh_targets?.find((item) => item.pending_start_job_id === job.id);
    if (target) return target.installation_id;
  }
  return status?.ssh_targets?.find(
    (item) =>
      item.pending_start_job_id === job.id &&
      (!item.deployment || item.deployment === job.deployment),
  )?.installation_id;
}

export function deployJobInspection(job: DeployJob, status?: PluginDeployerStatusOut) {
  if (!job.requires_inspection) return null;
  const pendingId = pendingSshInstallation(job, status);
  const inspection = describeJobInspection(
    pendingId ? { ...job, inspection_kind: "ssh_launch_pending" } : job,
  );
  if (!inspection) return null;
  let installationUrl: string | null = null;
  if (inspection.actionType === "ssh_recovery" || inspection.actionType === "instance_governance") {
    const id =
      ("installation_id" in job && job.installation_id) ||
      ("result" in job && job.result?.installation_id) ||
      job.request_summary?.installation_id ||
      pendingId;
    if (typeof id === "string" && id && (!pendingId || pendingId === id)) {
      installationUrl = inferenceInstallationUrl(id);
    }
  }
  return { ...inspection, installationUrl };
}

export function useCachedDeployerStatus() {
  return useQuery({
    queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
    queryFn: ({ signal }) => adminPluginDeploymentsApi.getStatus({ signal }),
    enabled: false,
  }).data;
}

export function refreshDeployJobs(client: QueryClient, options?: { cancelRefetch: boolean }) {
  return Promise.all([
    client.invalidateQueries({ queryKey: PLUGIN_DEPLOY_JOBS_QUERY_KEY }, options),
    client.invalidateQueries({ queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY }, options),
  ]);
}

export function deployJobKey(id: string) {
  return ["admin", "plugin-deployments", "job", id];
}

export function useAcknowledgeDeployJob() {
  const client = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  return useMutation({
    mutationFn: (id: string) => adminPluginDeploymentsApi.acknowledgeJob(id),
    retry: false,
    onSuccess: (job) => {
      pushToast({
        msg: `已解除任务 ${job.id.slice(0, 8)} 的核查锁定，正在刷新剩余阻塞项。`,
        kind: "success",
      });
    },
    onError: (err) => {
      pushToast({
        msg:
          err instanceof ApiError && err.status === 409
            ? "任务状态已变化，请按最新任务提示处理。"
            : err instanceof Error
              ? err.message
              : "解除锁定失败，请刷新后重试",
        kind: "error",
      });
    },
    onSettled: (_, __, id) =>
      Promise.all([
        client.invalidateQueries({ queryKey: deployJobKey(id) }),
        refreshDeployJobs(client),
      ]),
  });
}
