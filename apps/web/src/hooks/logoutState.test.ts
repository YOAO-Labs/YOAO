import { describe, expect, it } from "vitest";
import {
  IDLE_LOGOUT_STATE,
  isLogoutInFlight,
  logoutReducer,
  type LogoutState,
} from "./logoutState";

describe("logoutState", () => {
  it("enforces exclusive checking -> prompting -> syncing -> logging_out transitions", () => {
    let state: LogoutState = logoutReducer(IDLE_LOGOUT_STATE, {
      type: "START_CHECK",
      ownerId: "u1",
    });
    expect(state).toEqual({ kind: "checking", ownerId: "u1" });
    expect(isLogoutInFlight(state)).toBe(true);

    expect(logoutReducer(state, { type: "START_CHECK", ownerId: "u1" })).toBe(state);
    expect(logoutReducer(state, { type: "CANCEL" })).toBe(state);

    expect(
      logoutReducer(state, { type: "PROMPT", ownerId: "u2", pendingCount: 3, error: null }),
    ).toBe(state);

    state = logoutReducer(state, {
      type: "PROMPT",
      ownerId: "u1",
      pendingCount: 2,
      error: null,
    });
    expect(state).toEqual({ kind: "prompting", ownerId: "u1", pendingCount: 2, error: null });
    expect(isLogoutInFlight(state)).toBe(false);

    state = logoutReducer(state, { type: "START_SYNC", ownerId: "u1" });
    expect(state).toEqual({ kind: "syncing", ownerId: "u1", pendingCount: 2 });
    expect(isLogoutInFlight(state)).toBe(true);

    expect(logoutReducer(state, { type: "CANCEL" })).toBe(state);

    state = logoutReducer(state, { type: "SYNC_FAILED", ownerId: "u1", error: "network" });
    expect(state).toEqual({
      kind: "prompting",
      ownerId: "u1",
      pendingCount: 2,
      error: "network",
    });

    expect(logoutReducer(state, { type: "CANCEL" })).toBe(IDLE_LOGOUT_STATE);
  });

  it("prevents stale owner from starting logout", () => {
    const prompting: LogoutState = {
      kind: "prompting",
      ownerId: "u1",
      pendingCount: 1,
      error: null,
    };
    expect(logoutReducer(prompting, { type: "START_LOGOUT", ownerId: "u2" })).toBe(prompting);
    expect(logoutReducer(prompting, { type: "START_LOGOUT", ownerId: "u1" })).toEqual({
      kind: "logging_out",
      ownerId: "u1",
    });
  });
});
