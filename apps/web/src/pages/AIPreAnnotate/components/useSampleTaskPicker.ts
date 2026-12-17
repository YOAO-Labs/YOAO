import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { tasksApi } from "@/api/tasks";
import type { TaskResponse } from "@/types";
import type { PreannotateScopeState } from "./PreannotateScopePicker";

const BATCH_POOL_LIMIT = 20;

interface ScopeSampleSources {
  scopeKey: string;
  explicitTaskIds: string[];
  wholeBatchIds: string[];
}

export function extractScopeSampleSources(scope: PreannotateScopeState): ScopeSampleSources {
  const explicitSet = new Set<string>();
  const wholeBatchIds: string[] = [];

  for (const [batchId, sel] of Object.entries(scope.batches).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (sel.kind === "whole") {
      wholeBatchIds.push(batchId);
    } else {
      for (const taskId of Array.from(sel.taskIds).sort()) {
        explicitSet.add(taskId);
      }
    }
  }
  for (const taskId of Array.from(scope.unbatchedTaskIds).sort()) {
    explicitSet.add(taskId);
  }

  const explicitTaskIds = Array.from(explicitSet);
  const scopeKey = JSON.stringify({ explicitTaskIds, wholeBatchIds });
  return { scopeKey, explicitTaskIds, wholeBatchIds };
}

export interface SampleTaskPickerResult {
  sampleTask: TaskResponse | null;
  loading: boolean;
  error: string | null;
  canCycle: boolean;
  samplePositionLabel: string | null;
  nextSample: () => void;
  retrySample: () => void;
}

export function useSampleTaskPicker(args: {
  projectId: string;
  scope: PreannotateScopeState;
  enabled: boolean;
}): SampleTaskPickerResult {
  const { projectId, scope, enabled } = args;
  const sources = useMemo(() => extractScopeSampleSources(scope), [scope]);
  const hasExplicit = sources.explicitTaskIds.length > 0;
  const hasWholeBatch = sources.wholeBatchIds.length > 0;
  const hasAnyScope = hasExplicit || hasWholeBatch;

  const [navState, setNavState] = useState<{
    scopeKey: string;
    explicitIndex: number;
    batchIndex: number;
    poolIndex: number;
    cursor: string | null;
  }>({
    scopeKey: sources.scopeKey,
    explicitIndex: 0,
    batchIndex: 0,
    poolIndex: 0,
    cursor: null,
  });

  useEffect(() => {
    setNavState((prev) =>
      prev.scopeKey === sources.scopeKey
        ? prev
        : {
            scopeKey: sources.scopeKey,
            explicitIndex: 0,
            batchIndex: 0,
            poolIndex: 0,
            cursor: null,
          },
    );
  }, [sources.scopeKey]);

  const effectiveNav =
    navState.scopeKey === sources.scopeKey
      ? navState
      : {
          scopeKey: sources.scopeKey,
          explicitIndex: 0,
          batchIndex: 0,
          poolIndex: 0,
          cursor: null,
        };

  const currentExplicitId = hasExplicit
    ? (sources.explicitTaskIds[effectiveNav.explicitIndex % sources.explicitTaskIds.length] ?? null)
    : null;

  const currentBatchId =
    !hasExplicit && hasWholeBatch
      ? (sources.wholeBatchIds[effectiveNav.batchIndex % sources.wholeBatchIds.length] ?? null)
      : null;

  const explicitTaskQ = useQuery({
    queryKey: ["preannotate-sample-task", projectId, currentExplicitId],
    queryFn: ({ signal }) => tasksApi.get(currentExplicitId!, { signal }),
    enabled: enabled && Boolean(currentExplicitId),
    staleTime: 60_000,
  });

  const batchPoolQ = useQuery({
    queryKey: [
      "preannotate-sample-batch-pool",
      projectId,
      currentBatchId,
      effectiveNav.cursor ?? "",
    ],
    queryFn: ({ signal }) =>
      tasksApi.listByProject(
        projectId,
        {
          batch_id: currentBatchId!,
          limit: BATCH_POOL_LIMIT,
          ...(effectiveNav.cursor ? { cursor: effectiveNav.cursor } : {}),
        },
        { signal },
      ),
    enabled: enabled && Boolean(currentBatchId),
    staleTime: 60_000,
  });

  const poolItems = batchPoolQ.data?.items ?? [];
  const sampleTask: TaskResponse | null = hasExplicit
    ? (explicitTaskQ.data ?? null)
    : hasWholeBatch && poolItems.length > 0
      ? (poolItems[effectiveNav.poolIndex % poolItems.length] ?? null)
      : null;

  const canCycle = hasExplicit
    ? sources.explicitTaskIds.length > 1
    : hasWholeBatch &&
      (poolItems.length > 1 ||
        Boolean(batchPoolQ.data?.has_more && batchPoolQ.data?.next_cursor) ||
        sources.wholeBatchIds.length > 1);

  const nextSample = useCallback(() => {
    if (hasExplicit) {
      if (sources.explicitTaskIds.length <= 1) return;
      setNavState((prev) => ({
        ...prev,
        scopeKey: sources.scopeKey,
        explicitIndex: (prev.explicitIndex + 1) % sources.explicitTaskIds.length,
      }));
      return;
    }
    if (!hasWholeBatch) return;
    setNavState((prev) => {
      const nextPoolIndex = prev.poolIndex + 1;
      if (nextPoolIndex < poolItems.length) {
        return { ...prev, scopeKey: sources.scopeKey, poolIndex: nextPoolIndex };
      }
      if (batchPoolQ.data?.has_more && batchPoolQ.data.next_cursor) {
        return {
          ...prev,
          scopeKey: sources.scopeKey,
          poolIndex: 0,
          cursor: batchPoolQ.data.next_cursor,
        };
      }
      if (sources.wholeBatchIds.length > 1) {
        return {
          ...prev,
          scopeKey: sources.scopeKey,
          batchIndex: (prev.batchIndex + 1) % sources.wholeBatchIds.length,
          poolIndex: 0,
          cursor: null,
        };
      }
      return {
        ...prev,
        scopeKey: sources.scopeKey,
        poolIndex: 0,
        cursor: null,
      };
    });
  }, [
    hasExplicit,
    hasWholeBatch,
    sources.scopeKey,
    sources.explicitTaskIds.length,
    sources.wholeBatchIds.length,
    poolItems.length,
    batchPoolQ.data?.has_more,
    batchPoolQ.data?.next_cursor,
  ]);

  const retrySample = useCallback(() => {
    if (hasExplicit) {
      void explicitTaskQ.refetch();
    } else if (hasWholeBatch) {
      void batchPoolQ.refetch();
    }
  }, [hasExplicit, hasWholeBatch, explicitTaskQ, batchPoolQ]);

  const loading =
    enabled && hasAnyScope && (hasExplicit ? explicitTaskQ.isLoading : batchPoolQ.isLoading);
  const errorObj = hasExplicit ? explicitTaskQ.error : batchPoolQ.error;
  const error = errorObj instanceof Error ? errorObj.message : errorObj ? "加载预览样本失败" : null;

  const samplePositionLabel = hasExplicit
    ? `${(effectiveNav.explicitIndex % sources.explicitTaskIds.length) + 1} / ${sources.explicitTaskIds.length}`
    : hasWholeBatch && poolItems.length > 0
      ? `第 ${(effectiveNav.poolIndex % poolItems.length) + 1} 张`
      : null;

  return {
    sampleTask: hasAnyScope ? sampleTask : null,
    loading,
    error,
    canCycle,
    samplePositionLabel,
    nextSample,
    retrySample,
  };
}
