import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { TaskResponse } from "@/types";

import {
  relativeTaskTargetId,
  resolveSubmitBlockedReason,
  smartNextTaskTargetId,
  useWorkbenchTaskFlow,
} from "./useWorkbenchTaskFlow";

describe("relativeTaskTargetId", () => {
  it("高速连按时基于尚未提交的意图游标继续前进", () => {
    const taskIds = ["task-a", "task-b", "task-c", "task-d"];
    const first = relativeTaskTargetId(taskIds, "task-a", null, "next");
    const second = relativeTaskTargetId(taskIds, "task-a", first, "next");
    const third = relativeTaskTargetId(taskIds, "task-a", second, "next");

    expect([first, second, third]).toEqual(["task-b", "task-c", "task-d"]);
  });

  it("到达队列边界后不重复导航当前目标", () => {
    expect(relativeTaskTargetId(["task-a", "task-b"], "task-b", null, "next")).toBeNull();
    expect(relativeTaskTargetId(["task-a", "task-b"], "task-a", null, "prev")).toBeNull();
  });
});

describe("resolveSubmitBlockedReason", () => {
  it("waits for existing writes before considering a durable local queue", () => {
    expect(
      resolveSubmitBlockedReason({
        pendingWrites: 1,
        maskSaving: false,
        maskDraft: false,
        localDraft: false,
        queueCount: 2,
      }),
    ).toBe("工作台写入尚未完成");
    expect(
      resolveSubmitBlockedReason({
        pendingWrites: 0,
        maskSaving: false,
        maskDraft: false,
        localDraft: false,
        queueCount: 2,
      }),
    ).toBe("离线队列仍有操作待同步");
  });

  it("keeps a failed sync visible as a submit blocker until the owner resolves it", () => {
    expect(
      resolveSubmitBlockedReason({
        pendingWrites: 0,
        maskSaving: false,
        maskDraft: false,
        localDraft: false,
        queueCount: 0,
        syncError: "部分离线操作同步失败",
      }),
    ).toBe("部分离线操作同步失败");
  });
});

describe("useWorkbenchTaskFlow navigation guards and shared pending cursor", () => {
  const tasks = [
    { id: "task-1", status: "in_progress", total_annotations: 1, total_predictions: 0 },
    { id: "task-2", status: "pending", total_annotations: 0, total_predictions: 2 },
    { id: "task-3", status: "pending", total_annotations: 0, total_predictions: 5 },
  ] as unknown as TaskResponse[];

  it("smartNextTaskTargetId advances from pending target when chained", () => {
    const first = smartNextTaskTargetId(tasks, "task-1", null, "open");
    const second = smartNextTaskTargetId(tasks, "task-1", first, "open");
    expect([first, second]).toEqual(["task-2", "task-3"]);
  });

  it("preserves selectedId when leave guard rejects navigation and clears only after approval", async () => {
    let resolveNav!: (allowed: boolean) => void;
    const setCurrentTaskId = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveNav = resolve;
        }),
    );
    const setSelectedId = vi.fn();
    const { result } = renderHook(() =>
      useWorkbenchTaskFlow({
        taskId: "task-1",
        task: tasks[0],
        tasks,
        hasNextPage: false,
        isFetchingNextPage: false,
        fetchNextPage: vi.fn(),
        annotationsRef: { current: [] },
        annotationsData: [],
        currentProject: undefined,
        userBoxesCount: 0,
        setCurrentTaskId,
        setSelectedId,
        pushToast: vi.fn(),
        submitTaskMut: { mutate: vi.fn() },
      }),
    );

    act(() => result.current.navigateTask("next"));
    expect(setSelectedId).not.toHaveBeenCalled();

    await act(async () => {
      resolveNav(false);
      await Promise.resolve();
    });
    expect(setSelectedId).not.toHaveBeenCalled();

    act(() => result.current.smartNext("open"));
    expect(setCurrentTaskId).toHaveBeenLastCalledWith("task-2");
    expect(setSelectedId).not.toHaveBeenCalled();

    await act(async () => {
      resolveNav(true);
      await Promise.resolve();
    });
    expect(setSelectedId).toHaveBeenCalledWith(null);
  });

  it("shares pending target between navigateTask and smartNext", () => {
    const setCurrentTaskId = vi.fn(() => new Promise<boolean>(() => {}));
    const { result } = renderHook(() =>
      useWorkbenchTaskFlow({
        taskId: "task-1",
        task: tasks[0],
        tasks,
        hasNextPage: false,
        isFetchingNextPage: false,
        fetchNextPage: vi.fn(),
        annotationsRef: { current: [] },
        annotationsData: [],
        currentProject: undefined,
        userBoxesCount: 0,
        setCurrentTaskId,
        setSelectedId: vi.fn(),
        pushToast: vi.fn(),
        submitTaskMut: { mutate: vi.fn() },
      }),
    );

    act(() => {
      result.current.navigateTask("next");
      result.current.smartNext("open");
    });
    expect(setCurrentTaskId.mock.calls).toEqual([["task-2"], ["task-3"]]);
  });
});
