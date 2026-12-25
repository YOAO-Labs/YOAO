import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createDataManagerTask } from "@/test/dataManagerApi";
import type { AnnotationResponse } from "@/types";
import { useWorkbenchTaskFlow } from "./useWorkbenchTaskFlow";

function createTask(
  id: string,
  displayId: string,
  status: "pending" | "in_progress" | "completed" = "in_progress",
) {
  return createDataManagerTask({ id, display_id: displayId, status });
}

describe("useWorkbenchTaskFlow (D2b personal workflow)", () => {
  it("waits for pending autosave before completing and reports personal completion without review wording", async () => {
    const tasks = [createTask("t-1", "T-1"), createTask("t-2", "T-2", "pending")];
    const pushToast = vi.fn();
    const setCurrentTaskId = vi.fn().mockResolvedValue(true);
    const submitMutate = vi.fn((_id: string, opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.();
    });
    let resolveSave!: (value: { ok: boolean }) => void;
    const waitForPendingSaves = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const { result } = renderHook(() =>
      useWorkbenchTaskFlow({
        taskId: "t-1",
        task: tasks[0],
        tasks,
        hasNextPage: false,
        isFetchingNextPage: false,
        fetchNextPage: vi.fn(),
        annotationsRef: { current: [] as AnnotationResponse[] },
        annotationsData: [],
        currentProject: undefined,
        userBoxesCount: 2,
        isPersonal: true,
        waitForPendingSaves,
        setCurrentTaskId,
        setSelectedId: vi.fn(),
        pushToast,
        submitTaskMut: { mutate: submitMutate },
      }),
    );

    act(() => {
      result.current.handleSubmitTask();
      result.current.handleSubmitTask();
    });
    expect(waitForPendingSaves).toHaveBeenCalledTimes(1);
    expect(submitMutate).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave({ ok: true });
      await Promise.resolve();
    });

    expect(submitMutate).toHaveBeenCalledTimes(1);
    expect(submitMutate).toHaveBeenCalledWith("t-1", expect.any(Object));
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        msg: "已完成 T-1",
        kind: "success",
      }),
    );
    expect(setCurrentTaskId).toHaveBeenCalledWith("t-2");
  });

  it("never falsely completes when save fails, keeps draft, and allows retry after recovery", async () => {
    const tasks = [createTask("t-1", "T-1"), createTask("t-2", "T-2", "pending")];
    const pushToast = vi.fn();
    const setCurrentTaskId = vi.fn().mockResolvedValue(true);
    const submitMutate = vi.fn((_id: string, opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.();
    });
    const waitForPendingSaves = vi
      .fn<() => Promise<{ ok: boolean; error?: string }>>()
      .mockResolvedValueOnce({ ok: false, error: "标注写入失败，草稿已保留" })
      .mockResolvedValueOnce({ ok: true });

    const { result } = renderHook(() =>
      useWorkbenchTaskFlow({
        taskId: "t-1",
        task: tasks[0],
        tasks,
        hasNextPage: false,
        isFetchingNextPage: false,
        fetchNextPage: vi.fn(),
        annotationsRef: { current: [] as AnnotationResponse[] },
        annotationsData: [],
        currentProject: undefined,
        userBoxesCount: 1,
        isPersonal: true,
        waitForPendingSaves,
        setCurrentTaskId,
        setSelectedId: vi.fn(),
        pushToast,
        submitTaskMut: { mutate: submitMutate },
      }),
    );

    await act(async () => {
      result.current.handleSubmitTask();
      await Promise.resolve();
    });

    expect(submitMutate).not.toHaveBeenCalled();
    expect(setCurrentTaskId).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        msg: "保存失败，任务未完成",
        sub: "标注写入失败，草稿已保留",
        kind: "error",
      }),
    );

    await act(async () => {
      result.current.handleSubmitTask();
      await Promise.resolve();
    });
    expect(submitMutate).toHaveBeenCalledTimes(1);
    expect(setCurrentTaskId).toHaveBeenCalledWith("t-2");
  });

  it("cancels stale completion when user switches tasks before autosave settles", async () => {
    const tasks = [createTask("t-1", "T-1"), createTask("t-2", "T-2", "pending")];
    const pushToast = vi.fn();
    const submitMutate = vi.fn();
    let resolveSave!: (value: { ok: boolean }) => void;
    const waitForPendingSaves = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const { result, rerender } = renderHook(
      ({ taskId }) =>
        useWorkbenchTaskFlow({
          taskId,
          task: tasks.find((item) => item.id === taskId),
          tasks,
          hasNextPage: false,
          isFetchingNextPage: false,
          fetchNextPage: vi.fn(),
          annotationsRef: { current: [] as AnnotationResponse[] },
          annotationsData: [],
          currentProject: undefined,
          userBoxesCount: 1,
          isPersonal: true,
          waitForPendingSaves,
          setCurrentTaskId: vi.fn(),
          setSelectedId: vi.fn(),
          pushToast,
          submitTaskMut: { mutate: submitMutate },
        }),
      { initialProps: { taskId: "t-1" } },
    );

    act(() => {
      result.current.handleSubmitTask();
    });

    rerender({ taskId: "t-2" });

    await act(async () => {
      resolveSave({ ok: true });
      await Promise.resolve();
    });

    expect(submitMutate).not.toHaveBeenCalled();
  });
});
