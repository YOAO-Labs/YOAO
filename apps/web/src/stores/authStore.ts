import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { MeResponse } from "../api/auth";
import {
  consumeLocalSessionBootstrapToken,
  hasLocalSessionBootstrapProvider,
} from "../api/localSession";
import { randomId } from "../utils/id";

export type AuthLogoutReason = "none" | "proactive" | "expired";
export type LocalBootstrapStatus = "idle" | "bootstrapping" | "ready" | "failed";

export type AuthSession =
  | { status: "anonymous"; logoutReason: AuthLogoutReason }
  | {
      status: "authenticated";
      token: string;
      user: MeResponse;
      sessionId: string;
      loggingOut?: boolean;
    };

export interface LogoutOptions {
  reason?: Exclude<AuthLogoutReason, "none">;
}

interface AuthStore {
  session: AuthSession;
  token: string | null;
  user: MeResponse | null;
  sessionId: string | null;
  localBootstrapStatus: LocalBootstrapStatus;
  localBootstrapError: string | null;
  setToken: (token: string) => void;
  setUser: (user: MeResponse) => void;
  setAuth: (token: string, user: MeResponse) => void;
  beginLogout: (ownerId: string) => void;
  logout: (options?: LogoutOptions) => void;
  clearLogoutReason: () => void;
  resetLocalBootstrap: () => void;
  bootstrapLocalSession: () => Promise<boolean>;
  refreshSession: () => Promise<boolean>;
}

const ANONYMOUS_NONE: AuthSession = { status: "anonymous", logoutReason: "none" };
let activeLocalBootstrapPromise: Promise<boolean> | null = null;
let activeRefreshPromise: Promise<boolean> | null = null;

function validSessionId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 100 ? value : null;
}

function validLogoutReason(value: unknown): AuthLogoutReason | null {
  return value === "none" || value === "proactive" || value === "expired" ? value : null;
}

function extractPersistedAuth(
  persisted: unknown,
  hadAuthenticatedSession: boolean,
): {
  session: AuthSession;
  token: string | null;
  user: MeResponse | null;
  sessionId: string | null;
} {
  const saved = persisted as Partial<AuthStore> | undefined;
  const savedSession = saved?.session;
  if (savedSession && typeof savedSession === "object") {
    if (
      savedSession.status === "authenticated" &&
      typeof savedSession.token === "string" &&
      savedSession.token.length > 0 &&
      savedSession.user
    ) {
      const sid = validSessionId(savedSession.sessionId);
      if (sid) {
        return {
          session: {
            status: "authenticated",
            token: savedSession.token,
            user: savedSession.user,
            sessionId: sid,
          },
          token: savedSession.token,
          user: savedSession.user,
          sessionId: sid,
        };
      }
      return {
        session: ANONYMOUS_NONE,
        token: savedSession.token,
        user: savedSession.user,
        sessionId: null,
      };
    }
    if (savedSession.status === "anonymous") {
      const reason =
        validLogoutReason(savedSession.logoutReason) ??
        (hadAuthenticatedSession ? "proactive" : "none");
      return {
        session: { status: "anonymous", logoutReason: reason },
        token: null,
        user: null,
        sessionId: null,
      };
    }
  }

  const token = typeof saved?.token === "string" && saved.token.length > 0 ? saved.token : null;
  const user = saved?.user ?? null;
  const sid = validSessionId(saved?.sessionId);
  if (token && user && sid) {
    return {
      session: { status: "authenticated", token, user, sessionId: sid },
      token,
      user,
      sessionId: sid,
    };
  }
  if (token && user) {
    return {
      session: ANONYMOUS_NONE,
      token,
      user,
      sessionId: null,
    };
  }
  return {
    session: {
      status: "anonymous",
      logoutReason: !token && hadAuthenticatedSession ? "proactive" : "none",
    },
    token,
    user,
    sessionId: sid,
  };
}

export const useAuthStore = create<AuthStore>()(
  persist(
    (set, get) => ({
      session: ANONYMOUS_NONE,
      token: null,
      user: null,
      sessionId: null,
      localBootstrapStatus: "idle",
      localBootstrapError: null,
      setToken: (token) => {
        localStorage.setItem("token", token);
        set((state) => {
          const nextSessionId = state.token && state.sessionId ? state.sessionId : randomId();
          return {
            session: state.user
              ? {
                  status: "authenticated",
                  token,
                  user: state.user,
                  sessionId: nextSessionId,
                }
              : state.session,
            token,
            sessionId: nextSessionId,
          };
        });
      },
      setUser: (user) =>
        set((state) => {
          const nextSessionId =
            state.user?.id === user.id && state.sessionId ? state.sessionId : randomId();
          return {
            session: state.token
              ? {
                  status: "authenticated",
                  token: state.token,
                  user,
                  sessionId: nextSessionId,
                }
              : state.session,
            user,
            sessionId: nextSessionId,
          };
        }),
      setAuth: (token, user) => {
        localStorage.setItem("token", token);
        set((state) => {
          const nextSessionId =
            state.token === token && state.user?.id === user.id && state.sessionId
              ? state.sessionId
              : randomId();
          return {
            session: {
              status: "authenticated",
              token,
              user,
              sessionId: nextSessionId,
            },
            token,
            user,
            sessionId: nextSessionId,
            localBootstrapStatus: "ready",
            localBootstrapError: null,
          };
        });
      },
      beginLogout: (ownerId) =>
        set((state) => {
          if (state.session.status !== "authenticated" || state.session.user.id !== ownerId) {
            return state;
          }
          if (state.session.loggingOut) return state;
          return {
            session: {
              ...state.session,
              loggingOut: true,
            },
          };
        }),
      logout: (options) => {
        localStorage.removeItem("token");
        set((state) => {
          const reason: Exclude<AuthLogoutReason, "none"> =
            options?.reason ??
            (state.session.status === "authenticated" && state.session.loggingOut
              ? "proactive"
              : "expired");
          return {
            session: { status: "anonymous", logoutReason: reason },
            token: null,
            user: null,
            sessionId: null,
            localBootstrapStatus: "idle",
            localBootstrapError: null,
          };
        });
      },
      clearLogoutReason: () =>
        set((state) => {
          if (state.session.status !== "anonymous" || state.session.logoutReason === "none") {
            return state;
          }
          return {
            session: ANONYMOUS_NONE,
          };
        }),
      resetLocalBootstrap: () =>
        set({
          localBootstrapStatus: "idle",
          localBootstrapError: null,
        }),
      bootstrapLocalSession: async () => {
        const current = get();
        if (current.token && current.user) {
          if (current.localBootstrapStatus !== "ready") {
            set({ localBootstrapStatus: "ready", localBootstrapError: null });
          }
          return true;
        }
        if (!hasLocalSessionBootstrapProvider()) {
          return false;
        }
        if (activeLocalBootstrapPromise) {
          return activeLocalBootstrapPromise;
        }
        activeLocalBootstrapPromise = (async () => {
          set({ localBootstrapStatus: "bootstrapping", localBootstrapError: null });
          try {
            const bootstrapToken = await consumeLocalSessionBootstrapToken();
            if (!bootstrapToken) {
              set({
                localBootstrapStatus: "failed",
                localBootstrapError: "缺少有效的本地启动凭据",
              });
              return false;
            }
            const { authApi } = await import("../api/auth");
            const { access_token } = await authApi.exchangeLocalSession(bootstrapToken);
            const user = await authApi.me(access_token);
            get().setAuth(access_token, user);
            return true;
          } catch (error) {
            const message =
              error instanceof Error && error.message ? error.message : "本地会话建立失败";
            set({
              localBootstrapStatus: "failed",
              localBootstrapError: message,
            });
            return false;
          } finally {
            activeLocalBootstrapPromise = null;
          }
        })();
        return activeLocalBootstrapPromise;
      },
      refreshSession: async () => {
        if (activeRefreshPromise) {
          return activeRefreshPromise;
        }
        activeRefreshPromise = (async () => {
          const initial = get();
          if (!initial.token || !initial.sessionId) {
            return get().bootstrapLocalSession();
          }
          try {
            const { authApi } = await import("../api/auth");
            const { access_token } = await authApi.refresh();
            const latest = get();
            if (latest.session.status === "authenticated" && latest.session.loggingOut) {
              return false;
            }
            if (latest.sessionId !== initial.sessionId) {
              return false;
            }
            latest.setToken(access_token);
            return true;
          } catch {
            const latest = get();
            if (latest.sessionId === initial.sessionId && latest.token === initial.token) {
              latest.logout({ reason: "expired" });
            }
            if (hasLocalSessionBootstrapProvider()) {
              return get().bootstrapLocalSession();
            }
            return false;
          } finally {
            activeRefreshPromise = null;
          }
        })();
        return activeRefreshPromise;
      },
    }),
    {
      name: "auth-storage",
      partialize: (s) => ({
        session:
          s.session.status === "authenticated"
            ? {
                status: "authenticated" as const,
                token: s.session.token,
                user: s.session.user,
                sessionId: s.session.sessionId,
              }
            : s.session,
        token: s.token,
        user: s.user,
        sessionId: s.sessionId,
      }),
      merge: (persisted, current) => {
        const next = extractPersistedAuth(persisted, Boolean(current.token));
        return {
          ...current,
          ...next,
        };
      },
      onRehydrateStorage: () => (state) => {
        if (state?.token && state.user && !state.sessionId) state.setAuth(state.token, state.user);
      },
    },
  ),
);

export function isCurrentAuthOwner(userId: string): boolean {
  const current = useAuthStore.getState();
  return (
    current.user?.id === userId &&
    !!current.token &&
    current.token === localStorage.getItem("token")
  );
}

export interface AuthSessionOwner {
  userId: string;
  sessionId: string;
}

export function authSessionToken(owner: AuthSessionOwner): string | null {
  const { user, token, sessionId } = useAuthStore.getState();
  if (!token || user?.id !== owner.userId || sessionId !== owner.sessionId) return null;
  try {
    if (localStorage.getItem("token") !== token) return null;
    const saved = JSON.parse(localStorage.getItem("auth-storage") ?? "null")?.state;
    const authRecord = saved?.session?.status === "authenticated" ? saved.session : saved;
    return authRecord?.token === token &&
      authRecord.user?.id === owner.userId &&
      authRecord.sessionId === sessionId
      ? token
      : null;
  } catch {
    return null;
  }
}

export function bindAuthStorage(): () => void {
  const sync = (event: StorageEvent) => {
    if (event.storageArea !== localStorage) return;
    if (event.key !== null && event.key !== "token" && event.key !== "auth-storage") return;
    try {
      const stored = JSON.parse(localStorage.getItem("auth-storage") ?? "null");
      const storedToken: string | null =
        stored?.state?.session?.status === "authenticated"
          ? stored.state.session.token
          : (stored?.state?.token ?? null);
      const token = localStorage.getItem("token");
      if (storedToken !== token) return;
      void useAuthStore.persist.rehydrate();
    } catch {
      // Malformed storage cannot be adopted as an authenticated identity.
    }
  };
  window.addEventListener("storage", sync);
  return () => window.removeEventListener("storage", sync);
}
