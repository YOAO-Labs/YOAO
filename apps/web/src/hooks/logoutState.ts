export type LogoutState =
  | { kind: "idle" }
  | { kind: "checking"; ownerId: string }
  | { kind: "prompting"; ownerId: string; pendingCount: number | null; error: string | null }
  | { kind: "syncing"; ownerId: string; pendingCount: number | null }
  | { kind: "logging_out"; ownerId: string };

export const IDLE_LOGOUT_STATE: LogoutState = { kind: "idle" };

export type LogoutAction =
  | { type: "START_CHECK"; ownerId: string }
  | { type: "PROMPT"; ownerId: string; pendingCount: number | null; error: string | null }
  | { type: "START_SYNC"; ownerId: string }
  | { type: "SYNC_FAILED"; ownerId: string; error: string }
  | { type: "START_LOGOUT"; ownerId: string }
  | { type: "CANCEL" }
  | { type: "RESET" };

export function logoutReducer(state: LogoutState, action: LogoutAction): LogoutState {
  switch (action.type) {
    case "START_CHECK":
      return state.kind === "idle" ? { kind: "checking", ownerId: action.ownerId } : state;

    case "PROMPT":
      return state.kind === "checking" && state.ownerId === action.ownerId
        ? {
            kind: "prompting",
            ownerId: action.ownerId,
            pendingCount: action.pendingCount,
            error: action.error,
          }
        : state;

    case "START_SYNC":
      return state.kind === "prompting" && state.ownerId === action.ownerId
        ? {
            kind: "syncing",
            ownerId: action.ownerId,
            pendingCount: state.pendingCount,
          }
        : state;

    case "SYNC_FAILED":
      return state.kind === "syncing" && state.ownerId === action.ownerId
        ? {
            kind: "prompting",
            ownerId: action.ownerId,
            pendingCount: state.pendingCount,
            error: action.error,
          }
        : state;

    case "START_LOGOUT":
      if (state.kind === "idle") {
        return { kind: "logging_out", ownerId: action.ownerId };
      }
      if (
        (state.kind === "checking" || state.kind === "prompting" || state.kind === "syncing") &&
        state.ownerId === action.ownerId
      ) {
        return { kind: "logging_out", ownerId: action.ownerId };
      }
      return state;

    case "CANCEL":
      return state.kind === "prompting" ? IDLE_LOGOUT_STATE : state;

    case "RESET":
      return IDLE_LOGOUT_STATE;
  }
}

export function isLogoutInFlight(state: LogoutState): boolean {
  return state.kind === "checking" || state.kind === "syncing" || state.kind === "logging_out";
}
