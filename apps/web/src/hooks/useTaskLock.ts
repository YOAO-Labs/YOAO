import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ApiError } from "@/api";
import { clearActiveTaskLockTokenIfMatches, setActiveTaskLockToken, tasksApi } from "@/api/tasks";
import type { TaskLockConflictDetail, TaskLockResponse } from "@/types";

const HEARTBEAT_INTERVAL_MS = 60_000;

const taskLockOperations = new Map<string, Promise<void>>();

function enqueueLockOperation(taskId: string, operation: () => Promise<void>) {
  const pending = (taskLockOperations.get(taskId) ?? Promise.resolve()).then(operation);
  const settled = pending.catch(() => undefined);
  taskLockOperations.set(taskId, settled);
  void settled.then(() => {
    if (taskLockOperations.get(taskId) === settled) taskLockOperations.delete(taskId);
  });
  return settled;
}

function parseLockConflict(err: unknown): TaskLockConflictDetail | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const detail = err.detailRaw;
  if (!detail || typeof detail !== "object") return null;
  const typed = detail as TaskLockConflictDetail;
  return typed.reason === "task_locked_by_other" || typed.reason === "task_lock_taken_over"
    ? typed
    : null;
}

export type TaskLockState =
  | { readonly kind: "idle" }
  | { readonly kind: "paused"; readonly taskId: string }
  | { readonly kind: "acquiring"; readonly taskId: string }
  | { readonly kind: "held"; readonly taskId: string; readonly lock: TaskLockResponse }
  | {
      readonly kind: "conflict";
      readonly taskId: string;
      readonly conflict: TaskLockConflictDetail;
      readonly message: string;
    }
  | { readonly kind: "error"; readonly taskId: string; readonly message: string };

export type TaskLockAction =
  | { readonly type: "RESET" }
  | { readonly type: "PAUSE"; readonly taskId: string }
  | { readonly type: "RENEWED"; readonly taskId: string; readonly expireAt: string }
  | { readonly type: "ACQUIRE_STARTED"; readonly taskId: string }
  | { readonly type: "ACQUIRE_SUCCEEDED"; readonly taskId: string; readonly lock: TaskLockResponse }
  | {
      readonly type: "ACQUIRE_CONFLICT";
      readonly taskId: string;
      readonly conflict: TaskLockConflictDetail;
      readonly message: string;
    }
  | { readonly type: "ACQUIRE_FAILED"; readonly taskId: string; readonly message: string };

export const INITIAL_TASK_LOCK_STATE: TaskLockState = { kind: "idle" };

export function taskLockReducer(state: TaskLockState, action: TaskLockAction): TaskLockState {
  switch (action.type) {
    case "RESET":
      return state.kind === "idle" ? state : INITIAL_TASK_LOCK_STATE;
    case "PAUSE":
      return state.kind === "paused" && state.taskId === action.taskId
        ? state
        : { kind: "paused", taskId: action.taskId };
    case "ACQUIRE_STARTED":
      return state.kind === "acquiring" && state.taskId === action.taskId
        ? state
        : { kind: "acquiring", taskId: action.taskId };
    case "ACQUIRE_SUCCEEDED":
      return { kind: "held", taskId: action.taskId, lock: action.lock };
    case "RENEWED":
      if (state.kind !== "held" || state.taskId !== action.taskId) return state;
      return { ...state, lock: { ...state.lock, expire_at: action.expireAt } };
    case "ACQUIRE_CONFLICT":
      return {
        kind: "conflict",
        taskId: action.taskId,
        conflict: action.conflict,
        message: action.message,
      };
    case "ACQUIRE_FAILED":
      return {
        kind: "error",
        taskId: action.taskId,
        message: action.message,
      };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

interface SessionBoundLockState {
  session: { taskId: string | undefined };
  lockState: TaskLockState;
}

type SessionBoundAction =
  | {
      readonly type: "BIND_SESSION";
      readonly session: { taskId: string | undefined };
      readonly action: TaskLockAction;
    }
  | {
      readonly type: "SESSION_EVENT";
      readonly session: { taskId: string | undefined };
      readonly action: TaskLockAction;
    };

function sessionBoundReducer(
  state: SessionBoundLockState,
  event: SessionBoundAction,
): SessionBoundLockState {
  if (event.type === "BIND_SESSION") {
    return {
      session: event.session,
      lockState: taskLockReducer(INITIAL_TASK_LOCK_STATE, event.action),
    };
  }
  if (state.session !== event.session) return state;
  const next = taskLockReducer(state.lockState, event.action);
  return next === state.lockState ? state : { session: state.session, lockState: next };
}

export function useTaskLock(taskId: string | undefined, enabled = true) {
  const [pausedTaskId, setPausedTaskId] = useState<string | null>(null);
  const isPaused = enabled && taskId !== undefined && pausedTaskId === taskId;
  const sessionEnabled = enabled && taskId !== undefined && !isPaused;
  const session = useMemo(
    () => ({ taskId: sessionEnabled ? taskId : undefined }),
    [taskId, sessionEnabled],
  );
  const activeSessionRef = useRef<{
    taskId: string;
    session: typeof session;
    stop: () => Promise<void>;
  } | null>(null);
  const [boundState, dispatchBound] = useReducer(sessionBoundReducer, {
    session,
    lockState: INITIAL_TASK_LOCK_STATE,
  });
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    setPausedTaskId((paused) => (paused && paused !== taskId ? null : paused));
  }, [taskId]);

  useEffect(() => {
    const tid = session.taskId;
    if (!tid) {
      dispatchBound({
        type: "BIND_SESSION",
        session,
        action: isPaused && taskId ? { type: "PAUSE", taskId } : { type: "RESET" },
      });
      return;
    }
    dispatchBound({
      type: "BIND_SESSION",
      session,
      action: { type: "ACQUIRE_STARTED", taskId: tid },
    });

    let cancelled = false;
    let requestPending = true;
    let heartbeatTimer = 0;
    let countdownTimer = 0;
    let heldLockToken: string | null = null;
    let releasePromise: Promise<void> | null = null;

    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = 0;
      }
      if (countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = 0;
      }
    };

    const stop = () => {
      if (releasePromise) return releasePromise;
      cancelled = true;
      stopHeartbeat();
      const tokenToRelease = heldLockToken;
      clearActiveTaskLockTokenIfMatches(tid, tokenToRelease);
      releasePromise = enqueueLockOperation(tid, async () => {
        if (tokenToRelease) {
          await tasksApi.releaseLockKeepalive(tid, tokenToRelease);
        } else {
          await tasksApi.releaseLockKeepalive(tid);
        }
      });
      return releasePromise;
    };
    activeSessionRef.current = { taskId: tid, session, stop };

    const acquire = async (allowRetry = true, recovering = false): Promise<void> => {
      if (cancelled) return;
      try {
        const lock = await tasksApi.acquireLock(tid);
        if (!cancelled) {
          heldLockToken = lock.unique_id;
          setActiveTaskLockToken(tid, lock.unique_id);
          dispatchBound({
            type: "SESSION_EVENT",
            session,
            action: { type: "ACQUIRE_SUCCEEDED", taskId: tid, lock },
          });
          setNow(Date.now());
        } else if (lock.unique_id) {
          await tasksApi.releaseLockKeepalive(tid, lock.unique_id);
        }
      } catch (err: unknown) {
        if (cancelled) return;
        const lockConflict = parseLockConflict(err);
        if (!lockConflict && allowRetry) {
          await acquire(false, recovering);
          return;
        }
        stopHeartbeat();
        clearActiveTaskLockTokenIfMatches(tid, heldLockToken);
        if (lockConflict) {
          dispatchBound({
            type: "SESSION_EVENT",
            session,
            action: {
              type: "ACQUIRE_CONFLICT",
              taskId: tid,
              conflict: lockConflict,
              message:
                lockConflict.reason === "task_lock_taken_over"
                  ? (lockConflict.message ?? "该任务已在其他窗口打开并接管编辑")
                  : "Task is locked by another user",
            },
          });
        } else {
          const message = recovering
            ? "Lock expired"
            : err instanceof Error && err.message
              ? err.message
              : "Failed to acquire task lock";
          dispatchBound({
            type: "SESSION_EVENT",
            session,
            action: { type: "ACQUIRE_FAILED", taskId: tid, message },
          });
        }
      }
    };

    void enqueueLockOperation(tid, async () => {
      await acquire();
      requestPending = false;
    });

    heartbeatTimer = window.setInterval(() => {
      if (cancelled || requestPending) return;
      requestPending = true;
      void enqueueLockOperation(tid, async () => {
        try {
          if (cancelled) return;
          const renewed = heldLockToken
            ? await tasksApi.heartbeatLock(tid, heldLockToken)
            : await tasksApi.heartbeatLock(tid);
          if (cancelled || !renewed.expire_at) return;
          dispatchBound({
            type: "SESSION_EVENT",
            session,
            action: { type: "RENEWED", taskId: tid, expireAt: renewed.expire_at },
          });
          setNow(Date.now());
        } catch (err: unknown) {
          if (cancelled) return;
          const lockConflict = parseLockConflict(err);
          if (lockConflict) {
            stopHeartbeat();
            clearActiveTaskLockTokenIfMatches(tid, heldLockToken);
            heldLockToken = null;
            dispatchBound({
              type: "SESSION_EVENT",
              session,
              action: {
                type: "ACQUIRE_CONFLICT",
                taskId: tid,
                conflict: lockConflict,
                message:
                  lockConflict.reason === "task_lock_taken_over"
                    ? (lockConflict.message ?? "该任务已在其他窗口打开并接管编辑")
                    : "Task is locked by another user",
              },
            });
            return;
          }
          dispatchBound({
            type: "SESSION_EVENT",
            session,
            action: { type: "ACQUIRE_STARTED", taskId: tid },
          });
          await acquire(false, true);
        } finally {
          requestPending = false;
        }
      });
    }, HEARTBEAT_INTERVAL_MS);

    countdownTimer = window.setInterval(() => setNow(Date.now()), 1000);

    return () => {
      if (activeSessionRef.current?.session === session) activeSessionRef.current = null;
      void stop();
    };
  }, [session, isPaused, taskId]);

  const releaseForPhaseTransition = useCallback(async (ownerTaskId: string) => {
    const active = activeSessionRef.current;
    if (!active || active.taskId !== ownerTaskId) return;
    setPausedTaskId(ownerTaskId);
    dispatchBound({
      type: "SESSION_EVENT",
      session: active.session,
      action: { type: "PAUSE", taskId: ownerTaskId },
    });
    await active.stop();
  }, []);

  const resumeAfterPhaseTransitionFailure = useCallback((ownerTaskId: string) => {
    setPausedTaskId((paused) => (paused === ownerTaskId ? null : paused));
  }, []);

  const current = boundState.session === session && !!session.taskId;
  const lockState: TaskLockState = current
    ? boundState.lockState
    : isPaused && taskId
      ? { kind: "paused", taskId }
      : INITIAL_TASK_LOCK_STATE;
  const lock = lockState.kind === "held" ? lockState.lock : null;
  const lockConflict = lockState.kind === "conflict" ? lockState.conflict : null;
  const lockError =
    lockState.kind === "conflict" || lockState.kind === "error" ? lockState.message : null;

  return {
    lockState,
    lock,
    lockError,
    lockConflict,
    remainingMs: lock ? Math.max(0, new Date(lock.expire_at).getTime() - now) : 0,
    isLocked: lockState.kind === "held",
    releaseForPhaseTransition,
    resumeAfterPhaseTransitionFailure,
  };
}
