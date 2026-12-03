import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useWorkbenchTaskSample } from "@/pages/Workbench/state/useWorkbenchTaskSample";
import { createTestUser } from "@/test/auth";
import { useAuthStore } from "./authStore";
import { getTabMetrics } from "./tabMetrics";

const login = (id: string, role: "super_admin" | "project_admin" | "employee") =>
  useAuthStore.getState().setAuth(`jwt-${id}`, createTestUser({ id, role }));
afterEach(() => {
  vi.restoreAllMocks();
  useAuthStore.getState().logout();
});

it("区分还没加载的工作台和零标注；降权、登出、换号后不能读取旧任务", () => {
  login("owner", "super_admin");
  const { rerender, unmount } = renderHook(
    ({ rows }: { rows?: unknown[] }) => useWorkbenchTaskSample("task-east", rows),
    { initialProps: {} as { rows?: unknown[] } },
  );
  expect(getTabMetrics()?.lastTask).toBeNull();
  rerender({ rows: [] });
  expect(getTabMetrics()?.lastTask).toMatchObject({ taskId: "task-east", annotationCount: 0 });
  unmount();
  expect(getTabMetrics()?.lastTask?.taskId).toBe("task-east");
  act(() => login("owner", "employee"));
  expect(getTabMetrics()).toBeNull();
  act(() => login("owner", "project_admin"));
  expect(getTabMetrics()?.lastTask).toBeNull();
  act(() => useAuthStore.getState().logout());
  expect(getTabMetrics()).toBeNull();
  act(() => login("another", "super_admin"));
  expect(getTabMetrics()?.lastTask).toBeNull();
});
it("近一分钟的 API p95 没有样本时不显示零，切换身份也不保留耗时", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  login("first", "super_admin");
  const scope = getTabMetrics()!;
  expect(scope.apiP95Ms()).toBeNull();
  scope.recordApiRequest(1000);
  expect(scope.apiP95Ms()).toBe(0);
  for (let ms = 1; ms <= 20; ms++) scope.recordApiRequest(1000 - ms);
  expect(scope.apiP95Ms()).toBe(19);
  clock.mockReturnValue(61000);
  expect(scope.apiP95Ms()).toBeNull();
  scope.recordApiRequest(60900);
  login("second", "project_admin");
  expect(getTabMetrics()?.apiP95Ms()).toBeNull();
});
