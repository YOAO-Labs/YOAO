import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { MeResponse } from "@/api/auth";
import { tasksApi } from "@/api/tasks";
import { useAuthStore } from "@/stores/authStore";
import { useReviewClaim } from "./useTasks";

function claim(taskId: string, reviewer = "me") {
  return {
    task_id: taskId,
    reviewer_id: reviewer,
    reviewer_claimed_at: "2026-01-01T00:00:00Z",
    is_self: reviewer === "me",
  };
}

function renderClaim() {
  useAuthStore.getState().setAuth("token", { id: "me" } as MeResponse);
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return renderHook((taskId: string) => useReviewClaim(taskId), {
    initialProps: "a",
    reactStrictMode: true,
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAuthStore.getState().logout();
});

it("严格模式重新订阅后保留成功的审核认领，且只提交一次", async () => {
  const request = vi.spyOn(tasksApi, "reviewClaim").mockResolvedValue(claim("a"));
  const { result } = renderClaim();
  await waitFor(() => expect(result.current.initialSettled).toBe(true));
  expect(request).toHaveBeenCalledTimes(1);
  expect(result.current.canDecide).toBe(true);
  expect(result.current.ownsClaim()).toBe(true);
  expect(result.current.message).toBeNull();
});

it("切题后迟到的成功认领不能覆盖当前审核员", async () => {
  let release!: (value: ReturnType<typeof claim>) => void;
  const first = new Promise<ReturnType<typeof claim>>((resolve) => {
    release = resolve;
  });
  const request = vi
    .spyOn(tasksApi, "reviewClaim")
    .mockReturnValueOnce(first)
    .mockResolvedValueOnce(claim("b", "other"));
  const { result, rerender } = renderClaim();
  await waitFor(() => expect(request).toHaveBeenCalledWith("a"));
  rerender("b");
  await waitFor(() => expect(result.current.message).toContain("其他审核员"));
  await act(async () => {
    release(claim("a"));
    await first;
  });
  expect(result.current.canDecide).toBe(false);
  expect(result.current.ownsClaim()).toBe(false);
  expect(result.current.message).toContain("其他审核员");
});

it("重试期间保持图片就绪，成功后仅当前会话可审核", async () => {
  const request = vi
    .spyOn(tasksApi, "reviewClaim")
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(claim("a"));
  const { result } = renderClaim();
  await waitFor(() => expect(result.current.retry).toBeTypeOf("function"));
  expect(result.current.canDecide).toBe(false);
  act(() => result.current.retry?.());
  expect(result.current.initialSettled).toBe(true);
  expect(result.current.retry).toBeUndefined();
  await waitFor(() => expect(result.current.canDecide).toBe(true));
  expect(request).toHaveBeenCalledTimes(2);
  const ownsFirst = result.current.ownsClaim;
  act(() => useAuthStore.getState().logout());
  expect(ownsFirst()).toBe(false);
  expect(result.current.canDecide).toBe(false);
});

it("同一账号重新登录后丢弃旧会话迟到的认领结果", async () => {
  let finish!: (value: ReturnType<typeof claim>) => void;
  const first = new Promise<ReturnType<typeof claim>>((resolve) => {
    finish = resolve;
  });
  const request = vi
    .spyOn(tasksApi, "reviewClaim")
    .mockReturnValueOnce(first)
    .mockRejectedValueOnce(new TypeError("offline"));
  const { result } = renderClaim();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  act(() => useAuthStore.getState().setAuth("another-token", { id: "me" } as MeResponse));
  await waitFor(() => expect(result.current.retry).toBeTypeOf("function"));
  await act(async () => {
    finish(claim("a"));
    await first;
  });
  expect(result.current.canDecide).toBe(false);
  expect(result.current.retry).toBeTypeOf("function");
});
