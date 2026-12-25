import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { getActiveTaskLockToken, tasksApi } from "@/api/tasks";
import { useTaskLock } from "./useTaskLock";

afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup() {
  vi.useFakeTimers();
  const expires = () => new Date(Date.now() + 300_000).toISOString();
  vi.spyOn(tasksApi, "acquireLock").mockImplementation(async (taskId) => ({
    task_id: taskId,
    user_id: "annotator",
    unique_id: taskId,
    expire_at: expires(),
  }));
  vi.spyOn(tasksApi, "releaseLockKeepalive").mockResolvedValue(undefined);
  const heartbeat = vi.spyOn(tasksApi, "heartbeatLock").mockImplementation(async () => ({
    status: "renewed" as const,
    expire_at: expires(),
  }));
  const hook = renderHook((id: string) => useTaskLock(id), { initialProps: "one" });
  return { ...hook, heartbeat };
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it("uses server renewals beyond the original five minute lock", async () => {
  const { result, heartbeat } = setup();
  await advance(0);
  const original = Date.parse(result.current.lock!.expire_at);
  await advance(301_000);
  expect(Date.now()).toBeGreaterThan(original);
  expect(heartbeat).toHaveBeenCalledTimes(5);
  expect(result.current.remainingMs).toBe(299_000);
  expect(Date.parse(result.current.lock!.expire_at)).toBe(original + 300_000);
  expect(tasksApi.acquireLock).toHaveBeenCalledTimes(1);
});

it("discards a late renewal after switching tasks", async () => {
  const { result, rerender, heartbeat } = setup();
  let finish!: () => void;
  heartbeat.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: "renewed", expire_at: new Date(0).toISOString() });
      }),
  );
  await advance(60_000);
  rerender("two");
  await advance(0);
  const next = result.current.lock;
  expect(next?.task_id).toBe("two");
  finish();
  await advance(0);
  expect(result.current.lock).toEqual(next);
});

it("transitions to conflict without re-acquiring when another window takes over the lock", async () => {
  const { result, heartbeat } = setup();
  await advance(0);
  expect(result.current.isLocked).toBe(true);
  expect(getActiveTaskLockToken("one")).toBe("one");

  heartbeat.mockRejectedValueOnce(
    new ApiError(409, "taken over", {
      reason: "task_lock_taken_over",
      message: "该任务已在其他窗口打开并接管编辑权",
    }),
  );

  await advance(60_000);
  expect(result.current.lockState.kind).toBe("conflict");
  expect(result.current.lockConflict?.reason).toBe("task_lock_taken_over");
  expect(getActiveTaskLockToken("one")).toBeUndefined();
  expect(tasksApi.acquireLock).toHaveBeenCalledTimes(1);
});
