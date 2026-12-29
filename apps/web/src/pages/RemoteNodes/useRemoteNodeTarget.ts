import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  adminRemoteNodesApi,
  adminRemoteNodesListQueryKey,
  type RemoteComputeNodeOut,
} from "@/api/adminRemoteNodes";

export interface RemoteNodeTarget {
  nodes: RemoteComputeNodeOut[];
  paired: RemoteComputeNodeOut[];
  selectedNodeId: string | null | undefined;
  current: RemoteComputeNodeOut | null;
  selected: RemoteComputeNodeOut | null;
  loading: boolean;
  ready: boolean;
  error: boolean;
  refresh: () => void;
  select: (id: string) => void;
}

export function useRemoteNodeTarget({
  enabled,
  selectedNodeId,
  setSelectedNodeId,
}: {
  enabled: boolean;
  selectedNodeId: string | null | undefined;
  setSelectedNodeId: (id: string | null) => void;
}): RemoteNodeTarget {
  const { data, isPending, isFetching, isError, refetch } = useQuery({
    queryKey: adminRemoteNodesListQueryKey(false),
    queryFn: ({ signal }) => adminRemoteNodesApi.listNodes(false, signal),
    enabled,
    staleTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => void refetch();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [enabled, refetch]);

  const nodes = useMemo(() => data?.items ?? [], [data]);
  const paired = useMemo(() => nodes.filter((node) => node.status === "paired"), [nodes]);
  const loading = isFetching || isPending;
  const ready = enabled && !loading && !isError;
  const current = nodes.find((node) => node.id === selectedNodeId) ?? null;
  useEffect(() => {
    if (!ready || selectedNodeId !== undefined || !paired.length) return;
    setSelectedNodeId(paired.length === 1 ? paired[0].id : null);
  }, [ready, paired, selectedNodeId, setSelectedNodeId]);

  return {
    nodes,
    paired,
    selectedNodeId,
    current,
    selected: enabled && !isError && current?.status === "paired" ? current : null,
    loading,
    ready,
    error: isError,
    refresh: () => void refetch(),
    select: setSelectedNodeId,
  };
}
