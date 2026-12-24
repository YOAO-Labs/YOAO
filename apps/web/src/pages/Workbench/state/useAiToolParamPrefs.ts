import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { authApi } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { useUserPreferences, userPreferencesQueryKey } from "./useUserPreferences";

export function useAiToolParamPrefs(backendId: string | null | undefined) {
  const userId = useAuthStore((s) => s.user?.id);
  const queryClient = useQueryClient();
  const { prefs, loaded } = useUserPreferences();
  const server = prefs?.ai?.params_by_backend;
  const [byBackend, setByBackend] = useState<Record<string, Record<string, unknown>>>({});
  const pendingRef = useRef<Record<string, Record<string, unknown>> | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const queryClientRef = useRef(queryClient);
  queryClientRef.current = queryClient;

  useEffect(() => {
    if (userId) return;
    setByBackend({});
    pendingRef.current = null;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [userId]);

  useEffect(() => {
    setByBackend({ ...(server ?? {}), ...(pendingRef.current ?? {}) });
  }, [server]);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const payload = pendingRef.current;
      if (payload) {
        pendingRef.current = null;
        const activeUserId = userIdRef.current;
        authApi
          .updatePreferences({ ai: { params_by_backend: payload } })
          .then(() => {
            if (activeUserId) {
              return queryClientRef.current.invalidateQueries({
                queryKey: userPreferencesQueryKey(activeUserId),
              });
            }
          })
          .catch(() => {});
      }
    };
  }, []);

  const savedParams = backendId ? byBackend[backendId] : undefined;

  const save = useCallback(
    (params: Record<string, unknown>) => {
      if (!backendId) return;
      pendingRef.current = { ...(pendingRef.current ?? {}), [backendId]: params };
      setByBackend((prev) => ({ ...prev, [backendId]: params }));
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const payload = pendingRef.current;
        if (!payload) return;
        pendingRef.current = null;
        authApi
          .updatePreferences({ ai: { params_by_backend: payload } })
          .then(() => queryClient.invalidateQueries({ queryKey: userPreferencesQueryKey(userId) }))
          .catch(() => {});
      }, 600);
    },
    [backendId, queryClient, userId],
  );

  return { savedParams, loaded, save };
}
