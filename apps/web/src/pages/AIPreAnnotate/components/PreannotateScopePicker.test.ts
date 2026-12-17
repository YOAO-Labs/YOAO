import { describe, expect, it } from "vitest";

import {
  MAX_EXPLICIT_TASKS_PER_REQUEST,
  buildScopedDispatchPlan,
  hasAnyScopeSelection,
  summarizeScopeSelection,
  type PreannotateScopeState,
} from "./PreannotateScopePicker";

describe("PreannotateScopePicker 作用域分发与切片规划", () => {
  it("整批全跑保持单请求 batch_id，不传 task_ids，允许后端承接整批流转", () => {
    const scope: PreannotateScopeState = {
      batches: { "batch-1": { kind: "whole" } },
      unbatchedTaskIds: new Set(),
    };
    expect(hasAnyScopeSelection(scope)).toBe(true);
    const plan = buildScopedDispatchPlan(
      scope,
      { ml_backend_id: "bk-1", predict_mode: "skip_predicted" },
      { "batch-1": "第一批 (B-1)" },
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].payload).toEqual({
      ml_backend_id: "bk-1",
      predict_mode: "skip_predicted",
      batch_id: "batch-1",
    });
    expect(plan[0].idempotencyKey).toBeTruthy();
  });

  it("批次内指定超过 200 题时自动按 200 上限切片，同时保留 batch_id 与独立幂等键", () => {
    const taskIds = Array.from({ length: 205 }, (_, i) => `task-${i + 1}`);
    const scope: PreannotateScopeState = {
      batches: { "batch-2": { kind: "tasks", taskIds: new Set(taskIds) } },
      unbatchedTaskIds: new Set(["unbatched-1", "unbatched-2"]),
    };
    const summary = summarizeScopeSelection(scope, [
      { id: "batch-2", display_id: "B-2", name: "第二批", status: "active", total_tasks: 500 },
    ]);
    expect(summary).toEqual({
      wholeBatchCount: 0,
      partialBatchCount: 1,
      explicitTaskCount: 207,
      estimatedTotalTasks: 207,
      requestSliceCount: 3,
    });

    const plan = buildScopedDispatchPlan(scope, {
      ml_backend_id: "bk-1",
      predict_mode: "overwrite",
    });
    expect(plan).toHaveLength(3);
    expect(plan[0].payload.batch_id).toBe("batch-2");
    expect(plan[0].payload.task_ids).toHaveLength(MAX_EXPLICIT_TASKS_PER_REQUEST);
    expect(plan[1].payload.batch_id).toBe("batch-2");
    expect(plan[1].payload.task_ids).toHaveLength(5);
    expect(plan[2].payload.batch_id).toBeUndefined();
    expect(plan[2].payload.task_ids).toEqual(["unbatched-1", "unbatched-2"]);
    expect(new Set(plan.map((s) => s.idempotencyKey)).size).toBe(3);
  });
});
