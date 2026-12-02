import { useCallback, useReducer, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { authApi, type LoginPayload } from "../api/auth";
import { tasksApi } from "../api/tasks";
import {
  countDurably as offlineQueueCount,
  drain as drainOfflineQueue,
  replaceAnnotationId as replaceOfflineAnnotationId,
  type OfflineOp,
  type OfflineQueueScope,
} from "../pages/Workbench/state/offlineQueue";
import { isCurrentAuthOwner, useAuthStore } from "../stores/authStore";
import {
  IDLE_LOGOUT_STATE,
  isLogoutInFlight,
  logoutReducer,
  type LogoutAction,
  type LogoutState,
} from "./logoutState";

export type { LogoutAction, LogoutState } from "./logoutState";

export function useLogin() {
  const setAuth = useAuthStore((s) => s.setAuth);

  return useMutation({
    mutationFn: async (payload: LoginPayload) => {
      const { access_token } = await authApi.login(payload);
      const user = await authApi.me(access_token);
      setAuth(access_token, user);
      return user;
    },
  });
}

export type LogoutDecision = "sync" | "keep";

export interface LogoutPrompt {
  userId: string;
  pendingCount: number | null;
}

export interface LogoutController {
  requestLogout: () => Promise<void>;
  confirmLogout: (decision: LogoutDecision) => Promise<void>;
  cancelLogout: () => void;
  prompt: LogoutPrompt | null;
  syncError: string | null;
  isLoggingOut: boolean;
  state: LogoutState;
}

function scopeForUser(userId: string): OfflineQueueScope {
  return {
    userId,
    isCurrent: () => isCurrentAuthOwner(userId),
  };
}

async function flushLogoutOperation(op: OfflineOp, scope: OfflineQueueScope): Promise<void> {
  if (!scope.isCurrent?.() || op.userId !== scope.userId) {
    throw new Error("登录状态已变化，请刷新页面后使用原账号同步");
  }
  if (op.kind === "create") {
    const real = await tasksApi.createAnnotation(
      op.taskId,
      op.payload as Parameters<typeof tasksApi.createAnnotation>[1],
      op.id,
    );
    if (op.tmpId)
      await replaceOfflineAnnotationId(op.tmpId, real.id, { ...scope, taskId: op.taskId }, op.id);
    return;
  }
  if (op.kind === "update") {
    await tasksApi.updateAnnotation(
      op.taskId,
      op.annotationId,
      op.payload as Parameters<typeof tasksApi.updateAnnotation>[2],
      op.etag,
    );
    return;
  }
  await tasksApi.deleteAnnotation(op.taskId, op.annotationId);
}

export function useLogout(): LogoutController {
  const clearLocal = useAuthStore((s) => s.logout);
  const beginLogout = useAuthStore((s) => s.beginLogout);
  const navigate = useNavigate();
  const [state, rawDispatch] = useReducer(logoutReducer, IDLE_LOGOUT_STATE);
  const stateRef = useRef<LogoutState>(IDLE_LOGOUT_STATE);

  const transition = useCallback((action: LogoutAction): LogoutState => {
    const next = logoutReducer(stateRef.current, action);
    stateRef.current = next;
    rawDispatch(action);
    return next;
  }, []);

  const completeLogout = useCallback(
    async (ownerId?: string) => {
      const currentUserId = useAuthStore.getState().user?.id;
      if (ownerId && !isCurrentAuthOwner(ownerId)) {
        transition({ type: "RESET" });
        return;
      }
      if (ownerId) {
        beginLogout(ownerId);
      }
      if (currentUserId) {
        await authApi.logout().catch(() => {});
      }
      const next = useAuthStore.getState();
      if (ownerId && next.token !== null && !isCurrentAuthOwner(ownerId)) {
        transition({ type: "RESET" });
        return;
      }
      if (!ownerId && next.token !== null && next.user?.id !== currentUserId) {
        transition({ type: "RESET" });
        return;
      }
      clearLocal({ reason: "proactive" });
      transition({ type: "RESET" });
      navigate("/login", { replace: true });
    },
    [beginLogout, clearLocal, navigate, transition],
  );

  const requestLogout = useCallback(async () => {
    if (stateRef.current.kind !== "idle") return;
    const ownerId = useAuthStore.getState().user?.id;
    if (!ownerId) {
      transition({ type: "START_LOGOUT", ownerId: "" });
      clearLocal({ reason: "proactive" });
      transition({ type: "RESET" });
      navigate("/login", { replace: true });
      return;
    }
    transition({ type: "START_CHECK", ownerId });
    try {
      const pendingCount = await offlineQueueCount(scopeForUser(ownerId));
      if (useAuthStore.getState().user?.id !== ownerId) {
        transition({ type: "RESET" });
        return;
      }
      if (pendingCount > 0) {
        transition({ type: "PROMPT", ownerId, pendingCount, error: null });
        return;
      }
      transition({ type: "START_LOGOUT", ownerId });
      await completeLogout(ownerId);
    } catch {
      if (isCurrentAuthOwner(ownerId)) {
        transition({
          type: "PROMPT",
          ownerId,
          pendingCount: null,
          error: "无法读取本机待同步记录，请重试，或明确选择保留记录并退出",
        });
      } else {
        transition({ type: "RESET" });
      }
    }
  }, [clearLocal, completeLogout, navigate, transition]);

  const confirmLogout = useCallback(
    async (decision: LogoutDecision) => {
      const current = stateRef.current;
      if (current.kind !== "prompting") return;
      const { ownerId } = current;
      if (decision === "keep") {
        transition({ type: "START_LOGOUT", ownerId });
        await completeLogout(ownerId);
        return;
      }
      if (!isCurrentAuthOwner(ownerId)) {
        transition({ type: "RESET" });
        return;
      }
      transition({ type: "START_SYNC", ownerId });
      try {
        let result: { ok: number; failed: number };
        try {
          const scope = scopeForUser(ownerId);
          result = await drainOfflineQueue((op) => flushLogoutOperation(op, scope), scope);
        } catch (error) {
          if (!isCurrentAuthOwner(ownerId)) {
            transition({ type: "RESET" });
            return;
          }
          transition({
            type: "SYNC_FAILED",
            ownerId,
            error: `同步失败：${error instanceof Error ? error.message : String(error)}`,
          });
          return;
        }
        if (!isCurrentAuthOwner(ownerId)) {
          transition({ type: "RESET" });
          return;
        }
        const remaining = await offlineQueueCount(scopeForUser(ownerId));
        if (result.failed > 0 || remaining > 0) {
          transition({
            type: "SYNC_FAILED",
            ownerId,
            error: "仍有操作未同步，请重试或保留记录并退出",
          });
          return;
        }
        transition({ type: "START_LOGOUT", ownerId });
        await completeLogout(ownerId);
      } catch {
        if (isCurrentAuthOwner(ownerId)) {
          transition({
            type: "SYNC_FAILED",
            ownerId,
            error: "无法确认本机记录已同步，请重试或保留记录并退出",
          });
        } else {
          transition({ type: "RESET" });
        }
      }
    },
    [completeLogout, transition],
  );

  const cancelLogout = useCallback(() => {
    if (stateRef.current.kind === "prompting") {
      transition({ type: "CANCEL" });
    }
  }, [transition]);

  const prompt: LogoutPrompt | null =
    state.kind === "prompting" || state.kind === "syncing"
      ? { userId: state.ownerId, pendingCount: state.pendingCount }
      : null;
  const syncError = state.kind === "prompting" ? state.error : null;
  const isLoggingOut = isLogoutInFlight(state);

  return { requestLogout, confirmLogout, cancelLogout, prompt, syncError, isLoggingOut, state };
}

export function useLogoutAll() {
  const { setToken } = useAuthStore();
  return useMutation({
    mutationFn: async () => {
      const owner = useAuthStore.getState();
      const { access_token } = await authApi.logoutAll();
      const current = useAuthStore.getState();
      if (
        current.user?.id !== owner.user?.id ||
        current.token !== owner.token ||
        localStorage.getItem("token") !== owner.token
      )
        return;
      setToken(access_token);
    },
  });
}

export function useCurrentUser() {
  return useAuthStore((s) => s.user);
}
