import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { batchesApi } from "@/api/batches";
import { dashboardApi, type MyBatchItem } from "@/api/dashboard";
import { DecisionDialogHost } from "@/components/ui/DecisionDialogHost";
import { renderWithProviders } from "@/test/renderWithProviders";
import { MyBatchesCard } from "./MyBatchesCard";

const batch: MyBatchItem = {
  batch_id: "a",
  batch_display_id: "A",
  batch_name: "第一批",
  project_id: "project",
  project_name: "项目",
  status: "annotating",
  total_tasks: 1,
  review_tasks: 0,
  completed_tasks: 0,
  approved_tasks: 0,
  rejected_tasks: 0,
  progress_pct: 0,
  review_feedback: null,
  reviewed_at: null,
  reviewer: null,
};

afterEach(() => {
  vi.restoreAllMocks();
});

it("submits only the batches selected after clearing the previous selection", async () => {
  vi.spyOn(dashboardApi, "getMyBatches").mockResolvedValue({
    items: [batch, { ...batch, batch_id: "b", batch_display_id: "B", batch_name: "第二批" }],
    has_more: false,
    next_cursor: null,
    total: 2,
  });
  const submit = vi.spyOn(batchesApi, "submitReview").mockResolvedValue({
    batch_id: "b",
    status: "reviewing",
    submitted_tasks: 1,
    skipped_tasks: 0,
    remaining_tasks: 0,
  });
  renderWithProviders(<MyBatchesCard />, { children: <DecisionDialogHost /> });

  const first = await screen.findByRole("checkbox", { name: "选择 第一批" });
  fireEvent.click(first);
  fireEvent.click(screen.getByRole("button", { name: "清除选择" }));
  expect(first).not.toBeChecked();
  expect(screen.queryByRole("button", { name: "批量提交质检" })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("checkbox", { name: "选择 第二批" }));
  fireEvent.click(screen.getByRole("button", { name: "批量提交质检" }));
  const dialog = await screen.findByRole("alertdialog", { name: "批量提交质检" });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "提交质检" }));
  await waitFor(() => expect(submit.mock.calls).toEqual([["project", "b"]]));
});
