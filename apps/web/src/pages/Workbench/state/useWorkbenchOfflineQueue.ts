import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";

import { tasksApi } from "@/api/tasks";
import { ApiError } from "@/api/client";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { isCurrentAuthOwner } from "@/stores/authStore";
import type { AnnotationResponse } from "@/types";

import {
  drain,
  isOfflineCandidate,
  replaceAnnotationId as offlineQueueReplaceAnnotationId,
  type DrainOptions,
  type OfflineQueueScope,
  type OfflineOp,
} from "./offlineQueue";

interface ToastInput {
  msg: string;
  sub?: string;
  kind?: "success" | "warning" | "error" | "";
}

interface HistoryLike {
  replaceAnnotationId: (
    oldId: string,
    newId: string,
    taskId?: string,
    videoSegmentId?: string | null,
  ) => void;
}

const OFFLINE_REVOKED_MESSAGE =
  "项目权限已变更，已暂停离线同步；本机草稿仍保留，可切换账号或恢复权限后重试";

const OFFLINE_INDETERMINATE_MESSAGE = "网络不稳定，离线同步已暂停，将在恢复后自动重试";
const OFFLINE_STORAGE_WRITE_ERROR_MESSAGE = "无法保存到本机，请保留当前页面并检查浏览器存储";

export type OfflineQueueState =
  | { readonly kind: "idle" }
  | { readonly kind: "flushing" }
  | {
      readonly kind: "storage_error";
      readonly message: string;
      readonly retryFallback: (() => void | Promise<void>) | null;
    }
  | {
      readonly kind: "sync_error";
      readonly reason: "revoked" | "indeterminate" | "failed";
      readonly message: string;
    };

export type OfflineQueueAction =
  | { readonly type: "RESET" }
  | { readonly type: "QUEUE_EMPTIED" }
  | {
      readonly type: "STORAGE_WRITE_FAILED";
      readonly message: string;
      readonly retryFallback: (() => void | Promise<void>) | null;
    }
  | { readonly type: "STORAGE_WRITE_SUCCEEDED" }
  | { readonly type: "FLUSH_STARTED" }
  | { readonly type: "FLUSH_SUCCEEDED" }
  | {
      readonly type: "FLUSH_FAILED";
      readonly reason: "revoked" | "indeterminate" | "failed";
      readonly message: string;
    };

export const INITIAL_OFFLINE_QUEUE_STATE: OfflineQueueState = { kind: "idle" };

export function offlineQueueReducer(
  state: OfflineQueueState,
  action: OfflineQueueAction,
): OfflineQueueState {
  switch (action.type) {
    case "RESET":
      return state.kind === "idle" ? state : INITIAL_OFFLINE_QUEUE_STATE;
    case "QUEUE_EMPTIED":
      return state.kind === "sync_error" ? INITIAL_OFFLINE_QUEUE_STATE : state;
    case "STORAGE_WRITE_FAILED":
      return {
        kind: "storage_error",
        message: action.message,
        retryFallback: action.retryFallback,
      };
    case "STORAGE_WRITE_SUCCEEDED":
      return state.kind === "storage_error" ? INITIAL_OFFLINE_QUEUE_STATE : state;
    case "FLUSH_STARTED":
      return state.kind === "flushing" ? state : { kind: "flushing" };
    case "FLUSH_SUCCEEDED":
      return state.kind === "idle" ? state : INITIAL_OFFLINE_QUEUE_STATE;
    case "FLUSH_FAILED":
      return {
        kind: "sync_error",
        reason: action.reason,
        message: action.message,
      };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export function offlineQueueErrorOf(state: OfflineQueueState): string | null {
  if (state.kind === "storage_error" || state.kind === "sync_error") {
    return state.message;
  }
  return null;
}

export interface FlushAuthorizationOutcome {
  outcome: "authorized" | "denied" | "indeterminate";
}

export type FlushAuthorization =
  | boolean
  | FlushAuthorizationOutcome["outcome"]
  | FlushAuthorizationOutcome;

export function normalizeFlushAuthorization(value: FlushAuthorization): boolean | "indeterminate" {
  if (typeof value === "boolean") return value;
  const outcome = typeof value === "string" ? value : value.outcome;
  if (outcome === "indeterminate") return "indeterminate";
  return outcome === "authorized";
}

export function classifyReplayError(error: unknown): "denied" | "missing" | "retry" {
  if (!(error instanceof ApiError)) return "retry";
  if (error.status === 403) return "denied";
  if (error.status === 404) return "missing";
  return "retry";
}

const drainOptions = (shouldProcess: NonNullable<DrainOptions["shouldProcess"]>): DrainOptions => ({
  shouldProcess,
  classifyError: classifyReplayError,
});

export interface UseWorkbenchOfflineQueueArgs {
  history: HistoryLike;
  queryClient: QueryClient;
  pushToast: (toast: ToastInput) => void;
  userId?: string | null;
  taskId?: string;
  authorizeFlush?: (op: OfflineOp) => FlushAuthorization | Promise<FlushAuthorization>;
}

export interface UseWorkbenchOfflineQueueReturn {
  online: boolean;
  queueCount: number;
  queueReady: boolean;
  queueScope?: OfflineQueueScope;
  queueState: OfflineQueueState;
  syncError: string | null;
  clearSyncError: () => void;
  retrySyncError: () => Promise<boolean>;
  enqueueOnError: (err: unknown, fallback: () => void | Promise<void>) => Promise<void>;
  flushOne: (op: OfflineOp) => Promise<void>;
  flushAll: () => Promise<void>;
  classifyError: DrainOptions["classifyError"];
  drawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
}

export function useWorkbenchOfflineQueue({
  history,
  queryClient,
  pushToast,
  userId,
  taskId,
  authorizeFlush,
}: UseWorkbenchOfflineQueueArgs): UseWorkbenchOfflineQueueReturn {
  const queueScope = useMemo<OfflineQueueScope | undefined>(() => {
    return {
      userId: userId ?? "",
      isCurrent: () => !!userId && isCurrentAuthOwner(userId),
    };
  }, [userId]);
  const { online, queueCount, queueReady, queueReadError } = useOnlineStatus(queueScope);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [queueState, dispatchQueue] = useReducer(offlineQueueReducer, INITIAL_OFFLINE_QUEUE_STATE);
  const queueStateRef = useRef<OfflineQueueState>(queueState);
  queueStateRef.current = queueState;
  const currentTaskRef = useRef<string | undefined>(taskId);
  currentTaskRef.current = taskId;
  const authorizeFlushRef = useRef(authorizeFlush);
  authorizeFlushRef.current = authorizeFlush;

  useEffect(() => {
    dispatchQueue({ type: "RESET" });
  }, [userId]);
  useEffect(() => {
    if (queueCount === 0) dispatchQueue({ type: "QUEUE_EMPTIED" });
  }, [queueCount]);

  const assertCurrentOwner = useCallback(() => {
    if (!queueScope || !isCurrentAuthOwner(queueScope.userId)) {
      throw new Error("离线队列所属账号已切换，已暂停同步");
    }
  }, [queueScope]);

  const enqueueOnError = useCallback(
    async (err: unknown, fallback: () => void | Promise<void>) => {
      const ownsUi = () =>
        !!userId && isCurrentAuthOwner(userId) && currentTaskRef.current === taskId;
      if (isOfflineCandidate(err)) {
        try {
          await fallback();
          if (!ownsUi()) return;
          dispatchQueue({ type: "STORAGE_WRITE_SUCCEEDED" });
          pushToast({ msg: "已暂存到离线队列", sub: "恢复连接后将自动同步", kind: "warning" });
        } catch {
          if (!ownsUi()) return;
          dispatchQueue({
            type: "STORAGE_WRITE_FAILED",
            message: OFFLINE_STORAGE_WRITE_ERROR_MESSAGE,
            retryFallback: fallback,
          });
          pushToast({ msg: "本机保存失败，修改尚未保存", kind: "error" });
        }
      } else {
        if (!ownsUi()) return;
        pushToast({ msg: "操作失败", sub: String(err), kind: "error" });
      }
    },
    [pushToast, taskId, userId],
  );

  const flushOne = useCallback(
    async (op: OfflineOp) => {
      try {
        assertCurrentOwner();
        if (!op.userId || op.userId !== userId) {
          throw new Error("离线操作没有当前账号归属，已保留待原账号处理");
        }
        if (op.kind === "create") {
          const payload = op.payload as Parameters<typeof tasksApi.createAnnotation>[1];
          const real = await tasksApi.createAnnotation(op.taskId, payload, op.id);
          const canWriteCurrentTask = () =>
            !!userId && isCurrentAuthOwner(userId) && currentTaskRef.current === op.taskId;
          if (op.tmpId) {
            const scope = { userId: op.userId, taskId: op.taskId };
            await offlineQueueReplaceAnnotationId(op.tmpId, real.id, scope, op.id);
            const segmentId = op.videoSegmentId ?? payload.video_segment_id ?? null;
            if (userId && isCurrentAuthOwner(userId))
              history.replaceAnnotationId(op.tmpId, real.id, op.taskId, segmentId);
            if (canWriteCurrentTask()) {
              const key = segmentId
                ? ["annotations", op.taskId, segmentId]
                : ["annotations", op.taskId];
              queryClient.setQueryData<AnnotationResponse[]>(key, (prev) =>
                prev?.map((a) =>
                  a.id === op.tmpId ? { ...real, render_key: a.render_key ?? op.tmpId } : a,
                ),
              );
            }
          } else if (canWriteCurrentTask()) {
            queryClient.invalidateQueries({ queryKey: ["annotations", op.taskId] });
          }
        } else if (op.kind === "update") {
          await tasksApi.updateAnnotation(
            op.taskId,
            op.annotationId,
            op.payload as Parameters<typeof tasksApi.updateAnnotation>[2],
            op.etag,
          );
        } else {
          await tasksApi.deleteAnnotation(op.taskId, op.annotationId);
        }
      } catch (error) {
        if (
          !(error instanceof ApiError && (error.status === 403 || error.status === 404)) &&
          userId &&
          isCurrentAuthOwner(userId)
        ) {
          dispatchQueue({
            type: "FLUSH_FAILED",
            reason: "failed",
            message: "离线操作同步失败，请检查网络或任务权限后重试",
          });
        }
        throw error;
      }
    },
    [assertCurrentOwner, currentTaskRef, history, queryClient, userId],
  );

  const runFlushAll = useCallback(async (): Promise<{
    ok: number;
    failed: number;
    denied?: number;
    deferred?: number;
  } | null> => {
    if (!queueScope) return null;
    dispatchQueue({ type: "FLUSH_STARTED" });
    const result = await drain(
      flushOne,
      queueScope,
      drainOptions(async (op) => {
        const authorize = authorizeFlushRef.current;
        if (!authorize) return true;
        return normalizeFlushAuthorization(await authorize(op));
      }),
    );
    if (!queueScope.isCurrent?.()) return null;
    if (result.ok > 0) {
      queryClient.invalidateQueries({ queryKey: ["annotations"] });
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      pushToast({ msg: `已同步 ${result.ok} 条离线操作`, kind: "success" });
    }
    if ((result.denied ?? 0) > 0) {
      dispatchQueue({
        type: "FLUSH_FAILED",
        reason: "revoked",
        message: OFFLINE_REVOKED_MESSAGE,
      });
    } else if ((result.deferred ?? 0) > 0) {
      dispatchQueue({
        type: "FLUSH_FAILED",
        reason: "indeterminate",
        message: OFFLINE_INDETERMINATE_MESSAGE,
      });
    } else if (result.failed > 0) {
      dispatchQueue({
        type: "FLUSH_FAILED",
        reason: "failed",
        message: "部分离线操作同步失败",
      });
      pushToast({ msg: "部分操作仍未能同步", sub: "请检查网络后重试", kind: "warning" });
    } else {
      dispatchQueue({ type: "FLUSH_SUCCEEDED" });
    }
    return result;
  }, [flushOne, pushToast, queryClient, queueScope]);

  const runFlushAllRef = useRef(runFlushAll);
  runFlushAllRef.current = runFlushAll;
  const [retryNonce, bumpRetryNonce] = useState(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);
  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    if (!online || queueCount === 0) {
      clearRetryTimer();
      retryAttemptRef.current = 0;
    }
  }, [online, queueCount, clearRetryTimer]);
  useEffect(() => clearRetryTimer, [clearRetryTimer]);

  const clearSyncError = useCallback(() => {
    clearRetryTimer();
    retryAttemptRef.current = 0;
    dispatchQueue({ type: "RESET" });
  }, [clearRetryTimer]);

  const flushAllWithRetry = useCallback(async () => {
    if (queueCount === 0 && queueStateRef.current.kind === "storage_error") {
      const retryFallback = queueStateRef.current.retryFallback;
      if (retryFallback) {
        try {
          await retryFallback();
          if (userId && isCurrentAuthOwner(userId)) {
            dispatchQueue({ type: "STORAGE_WRITE_SUCCEEDED" });
            pushToast({ msg: "已重新暂存到离线队列", kind: "success" });
          }
        } catch {
          if (userId && isCurrentAuthOwner(userId)) {
            dispatchQueue({
              type: "STORAGE_WRITE_FAILED",
              message: OFFLINE_STORAGE_WRITE_ERROR_MESSAGE,
              retryFallback,
            });
            pushToast({ msg: "本机保存失败，修改尚未保存", kind: "error" });
          }
        }
      }
      return;
    }
    let result: Awaited<ReturnType<typeof runFlushAllRef.current>> = null;
    try {
      result = await runFlushAllRef.current();
    } catch {
      return;
    }
    const transient = result !== null && ((result.deferred ?? 0) > 0 || (result.failed ?? 0) > 0);
    clearRetryTimer();
    if (transient) {
      const attempt = Math.min(retryAttemptRef.current, 5);
      retryAttemptRef.current = attempt + 1;
      const delay = Math.min(60_000, 2_000 * 2 ** attempt);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        bumpRetryNonce((value) => value + 1);
      }, delay);
    } else {
      retryAttemptRef.current = 0;
    }
  }, [clearRetryTimer, pushToast, queueCount, userId]);

  const retrySyncError = useCallback(async (): Promise<boolean> => {
    const current = queueStateRef.current;
    if (current.kind === "storage_error") {
      if (!current.retryFallback) {
        dispatchQueue({ type: "RESET" });
        return true;
      }
      try {
        await current.retryFallback();
        if (!userId || !isCurrentAuthOwner(userId)) return false;
        dispatchQueue({ type: "STORAGE_WRITE_SUCCEEDED" });
        pushToast({ msg: "已重新暂存到离线队列", kind: "success" });
        return true;
      } catch {
        if (userId && isCurrentAuthOwner(userId)) {
          dispatchQueue({
            type: "STORAGE_WRITE_FAILED",
            message: OFFLINE_STORAGE_WRITE_ERROR_MESSAGE,
            retryFallback: current.retryFallback,
          });
          pushToast({ msg: "本机保存失败，修改尚未保存", kind: "error" });
        }
        return false;
      }
    }
    if (queueCount > 0) {
      await flushAllWithRetry();
      return queueStateRef.current.kind === "idle";
    }
    dispatchQueue({ type: "RESET" });
    return true;
  }, [flushAllWithRetry, pushToast, queueCount, userId]);

  const flushAllWithRetryRef = useRef(flushAllWithRetry);
  flushAllWithRetryRef.current = flushAllWithRetry;
  useEffect(() => {
    if (online && queueReady && queueCount > 0) void flushAllWithRetryRef.current();
  }, [online, queueCount, queueReady, userId, authorizeFlush, retryNonce]);

  const openDrawer = useCallback(() => setDrawerOpen(true), []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  return {
    online,
    queueCount,
    queueReady,
    queueScope,
    queueState,
    syncError: queueReadError ?? offlineQueueErrorOf(queueState),
    clearSyncError,
    retrySyncError,
    enqueueOnError,
    flushOne,
    flushAll: flushAllWithRetry,
    classifyError: classifyReplayError,
    drawerOpen,
    openDrawer,
    closeDrawer,
  };
}
