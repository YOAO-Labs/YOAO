import { useCallback, useEffect, useMemo, useReducer } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  authApi,
  type ShortcutMatchMode,
  type UserPreferences,
  type UserPreferencesPatch,
} from "@/api/auth";
import { shortcutMode } from "./shortcutMode";
import { authSessionToken, useAuthStore } from "@/stores/authStore";
import {
  parseStoredShortcutOverrides,
  resolveEffectiveCommands,
  type ShortcutBinding,
  type ShortcutDomain,
} from "./hotkeyBindings";
import { useUserPreferences, userPreferencesQueryKey } from "./useUserPreferences";

export interface ShortcutWriteRequest {
  domain: ShortcutDomain;
  commandId: string;
  bindings: ShortcutBinding[] | null;
}

const writeKey = (req: Pick<ShortcutWriteRequest, "domain" | "commandId">) =>
  `${req.domain}:${req.commandId}`;

type WriteRequest = ShortcutWriteRequest | { matchMode: ShortcutMatchMode };
const modeKey = "matchMode";

export interface ShortcutSaveFailure {
  request: WriteRequest;
}

const writeChains = new WeakMap<QueryClient, Map<string, Promise<void>>>();

export function useWorkbenchShortcutPreferences() {
  const { prefs, loaded, error, refetch, userId } = useUserPreferences();
  const sessionId = useAuthStore((state) => state.sessionId);
  const queryClient = useQueryClient();
  const matchMode = shortcutMode(prefs?.workbench?.shortcuts);
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);

  const parsed = useMemo(() => parseStoredShortcutOverrides(prefs?.workbench?.shortcuts), [prefs]);
  const effective = useMemo(() => resolveEffectiveCommands(parsed.overrides), [parsed.overrides]);
  const loadFailed = prefs === undefined && !!error;

  const session = useMemo(
    () => ({
      owner: userId && sessionId ? { userId, sessionId } : null,
      active: true,
      latest: new Map<string, WriteRequest>(),
      pending: new Set<string>(),
      failures: new Map<string, ShortcutSaveFailure>(),
    }),
    [userId, sessionId],
  );

  useEffect(() => {
    session.active = true;
    return () => {
      session.active = false;
      session.latest.clear();
      session.pending.clear();
      session.failures.clear();
    };
  }, [session]);

  const sameAccount = useCallback(
    () => !!session.owner && !!authSessionToken(session.owner),
    [session],
  );

  const ownsSession = useCallback(() => session.active && sameAccount(), [session, sameAccount]);

  const runWrite = useCallback(
    async (request: WriteRequest) => {
      if (!ownsSession() || !session.owner) return;
      const payload: UserPreferencesPatch = {
        workbench: {
          shortcuts:
            "matchMode" in request
              ? { matchMode: request.matchMode }
              : {
                  [request.domain]: { [request.commandId]: request.bindings },
                },
        },
      };
      const response = await authApi.updatePreferences(payload, session.owner);
      if (!sameAccount()) return;
      const returned = response.workbench.shortcuts;
      if (
        "matchMode" in request &&
        (returned?.schemaVersion !== 1 || returned.matchMode !== request.matchMode)
      ) {
        throw new Error("Shortcut mode was not confirmed");
      }
      const queryKey = userPreferencesQueryKey(session.owner.userId);
      await queryClient.cancelQueries({ queryKey, exact: true });
      if (!sameAccount()) return;
      queryClient.setQueryData<UserPreferences>(queryKey, (previous) => {
        if (!previous) return response;
        const shortcuts = previous.workbench.shortcuts ?? returned;
        if (!shortcuts) return previous;
        if ("matchMode" in request) {
          return {
            ...previous,
            workbench: {
              ...previous.workbench,
              shortcuts: { ...shortcuts, matchMode: request.matchMode },
            },
          };
        }
        const bucket = { ...shortcuts[request.domain] };
        const saved = returned?.[request.domain]?.[request.commandId];
        if (saved === undefined) delete bucket[request.commandId];
        else bucket[request.commandId] = saved;
        return {
          ...previous,
          workbench: {
            ...previous.workbench,
            shortcuts: { ...shortcuts, [request.domain]: bucket },
          },
        };
      });
    },
    [ownsSession, sameAccount, queryClient, session],
  );

  const enqueue = useCallback(
    (input: WriteRequest) => {
      if (!loaded || loadFailed || !ownsSession()) return;
      const request =
        "matchMode" in input
          ? input
          : {
              ...input,
              bindings:
                input.bindings?.map((binding) => ({
                  ...binding,
                  modifiers: [...binding.modifiers],
                })) ?? null,
            };
      const key = "matchMode" in request ? modeKey : writeKey(request);
      session.latest.set(key, request);
      session.failures.delete(key);
      session.pending.add(key);
      refresh();
      let chains = writeChains.get(queryClient);
      if (!chains) {
        chains = new Map();
        writeChains.set(queryClient, chains);
      }
      const chainKey = `${session.owner?.userId}:${key}`;
      const previous = chains.get(chainKey) ?? Promise.resolve();
      const chain = previous
        .then(async () => {
          if (!ownsSession() || session.latest.get(key) !== request) return;
          try {
            await runWrite(request);
            if (!ownsSession() || session.latest.get(key) !== request) return;
            session.latest.delete(key);
            session.pending.delete(key);
            refresh();
          } catch {
            if (!ownsSession() || session.latest.get(key) !== request) return;
            session.pending.delete(key);
            session.failures.set(key, { request });
            refresh();
          }
        })
        .finally(() => {
          if (chains.get(chainKey) === chain) chains.delete(chainKey);
        });
      chains.set(chainKey, chain);
    },
    [loaded, loadFailed, ownsSession, queryClient, runWrite, session],
  );

  const saveCommand = useCallback((input: ShortcutWriteRequest) => enqueue(input), [enqueue]);
  const saveMode = useCallback(
    (next: ShortcutMatchMode) => {
      if (!parsed.opaque) enqueue({ matchMode: next });
    },
    [enqueue, parsed.opaque],
  );

  const retrySave = useCallback(
    (domain: ShortcutDomain, commandId: string) => {
      const failure = session.failures.get(writeKey({ domain, commandId }));
      if (failure) enqueue(failure.request);
    },
    [session, enqueue],
  );

  const discard = useCallback(
    (key: string) => {
      if (!ownsSession()) return;
      session.latest.delete(key);
      session.pending.delete(key);
      session.failures.delete(key);
      refresh();
    },
    [ownsSession, session],
  );

  const { previewEffective, pendingKeys, failedMap } = useMemo(() => {
    const overrides = {
      common: { ...parsed.overrides.common },
      image: { ...parsed.overrides.image },
      video: { ...parsed.overrides.video },
    };
    for (const request of session.latest.values()) {
      if ("domain" in request) overrides[request.domain][request.commandId] = request.bindings;
    }
    return {
      previewEffective: resolveEffectiveCommands(overrides),
      pendingKeys: new Set(session.pending) as ReadonlySet<string>,
      failedMap: new Map(session.failures) as ReadonlyMap<string, ShortcutSaveFailure>,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed.overrides, session, revision]);

  const modeFailure = failedMap.get(modeKey)?.request;
  return {
    matchMode,
    saveMode,
    modePending: pendingKeys.has(modeKey),
    failedMode: modeFailure && "matchMode" in modeFailure ? modeFailure.matchMode : undefined,
    discardMode: () => discard(modeKey),
    overrides: parsed.overrides,
    issues: parsed.issues,
    opaque: parsed.opaque,
    effective,
    previewEffective,
    loaded: loaded && !loadFailed,
    loadError: loadFailed ? error : null,
    retryLoad: refetch,
    userId,
    saveCommand,
    retrySave,
    discardPending: (domain: ShortcutDomain, commandId: string) =>
      discard(writeKey({ domain, commandId })),
    pendingKeys,
    failedMap,
  };
}

export type WorkbenchShortcutPreferencesState = ReturnType<typeof useWorkbenchShortcutPreferences>;
