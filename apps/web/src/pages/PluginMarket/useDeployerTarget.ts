import { useCallback, useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOYER_NODES_QUERY_KEY,
  type PluginDeployerNodeOut,
  type PluginDeployerStatusOut,
} from "@/api/adminPluginDeployments";
import {
  describeDeployerNodeIssue,
  isDeployerNodeEligibleFor,
  mergeDeployerNodes,
  type DeployerRequirement,
  type MergedDeployerNode,
} from "./deployerDomain";

export interface DeployerIdentity {
  deployment: string;
  nodeId?: string | null;
  runnerId?: string;
}

export type DeployerChoice = DeployerIdentity | null | undefined;

interface DeployerInventory {
  nodes: MergedDeployerNode[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
  ready: boolean;
  deployerStatus: PluginDeployerStatusOut | null;
}

export interface DeployerTarget extends DeployerInventory {
  eligible: MergedDeployerNode[];
  selected: MergedDeployerNode | null;
  node: PluginDeployerNodeOut | null;
  issue: string | null;
  focusNode: MergedDeployerNode | null;
  choice: DeployerChoice;
  select: (deployment: string) => PluginDeployerNodeOut | undefined;
}

export function useDeployerInventory({
  enabled,
  deployerStatus,
  statusLoading,
  onRefreshStatus,
}: {
  enabled: boolean;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
}): DeployerInventory {
  const ledger = useQuery({
    queryKey: PLUGIN_DEPLOYER_NODES_QUERY_KEY,
    queryFn: ({ signal }) => adminPluginDeploymentsApi.listNodes(signal),
    enabled,
    staleTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const { refetch } = ledger;
  const refresh = useCallback(() => {
    onRefreshStatus();
    void refetch();
  }, [onRefreshStatus, refetch]);
  useEffect(() => {
    if (!enabled) return;
    onRefreshStatus();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [enabled, onRefreshStatus, refresh]);

  const nodes = useMemo(
    () => mergeDeployerNodes(deployerStatus, ledger.data, { ledgerFailed: ledger.isError }),
    [deployerStatus, ledger.data, ledger.isError],
  );
  const loading = statusLoading || ledger.isFetching || ledger.isPending;
  const error = ledger.isError
    ? "部署器台账未刷新，请刷新后重试。"
    : !deployerStatus && !statusLoading
      ? "部署器心跳未刷新，请检查连接后重试。"
      : null;
  return { nodes, loading, error, refresh, ready: enabled && !loading && !error, deployerStatus };
}

function identityOf(node: PluginDeployerNodeOut): DeployerIdentity {
  return { deployment: node.deployment, runnerId: node.runner_id, nodeId: node.node_id ?? null };
}

export function useDeployerTarget({
  inventory,
  requirement,
  choice,
  setChoice,
  check,
}: {
  inventory: DeployerInventory;
  requirement: DeployerRequirement;
  choice: DeployerChoice;
  setChoice: (choice: DeployerChoice) => void;
  check: (node: MergedDeployerNode) => string | null;
}): DeployerTarget {
  const { nodes, ready, error, deployerStatus } = inventory;
  const eligible = nodes.filter(
    (node) => isDeployerNodeEligibleFor(node, requirement) && !check(node),
  );
  const current = choice && nodes.find((node) => node.deployment === choice.deployment);
  const sole = eligible.length === 1 ? eligible[0] : null;
  const candidate = choice === undefined ? sole : current;
  const heartbeat = candidate?.heartbeat;
  const replaced =
    choice &&
    heartbeat &&
    ((choice.runnerId !== undefined && choice.runnerId !== heartbeat.runner_id) ||
      (choice.nodeId !== undefined && choice.nodeId !== (heartbeat.node_id ?? null)));
  const selected =
    (ready || choice?.runnerId) && candidate && !replaced && eligible.includes(candidate)
      ? candidate
      : null;
  const node = selected?.heartbeat ?? null;

  useEffect(() => {
    if (!ready) return;
    if (node && !choice?.runnerId) setChoice(identityOf(node));
    else if (choice === undefined && eligible.length > 1) setChoice(null);
  }, [ready, node, choice, setChoice, eligible.length]);

  const focusNode =
    current ?? (!choice && !eligible.length && nodes.length === 1 ? nodes[0] : null);
  let issue = error;
  if (!issue && choice && !current) {
    issue = `原选部署器 ${choice.deployment} 已不可用。请检查连接或选择其他部署器。`;
  } else if (!issue && replaced) {
    issue = `部署器 ${choice?.deployment} 的身份已变化，请核实后重新选择。`;
  } else if (!issue && focusNode && !selected) {
    issue = describeDeployerNodeIssue(focusNode, requirement) ?? check(focusNode);
  } else if (!issue && !eligible.length) {
    issue =
      nodes.length === 0
        ? deployerStatus?.reason || "未检测到部署器，请先配对并启动部署器。"
        : requirement === "build"
          ? "没有符合构建来源和仓库限制的部署器，请检查构建配置。"
          : "没有符合当前要求的部署器，请检查连接和运行环境。";
  }

  return {
    ...inventory,
    eligible,
    selected,
    node,
    issue,
    focusNode,
    choice,
    select(deployment: string) {
      const next = eligible.find((item) => item.deployment === deployment)?.heartbeat;
      if (!ready || !next) return;
      setChoice(identityOf(next));
      return next;
    },
  };
}
