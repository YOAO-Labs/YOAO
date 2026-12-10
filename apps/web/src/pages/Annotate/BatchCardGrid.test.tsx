import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MyBatchItem, ReviewingBatchItem } from "@/api/dashboard";
import { BatchCardGrid } from "./BatchCardGrid";
import { ReviewBatchCardGrid } from "../Review/ReviewBatchCardGrid";

const batch: MyBatchItem & ReviewingBatchItem = {
  batch_id: "sample",
  batch_name: "样例批次",
  batch_display_id: "B-00",
  project_id: "p1",
  project_name: "项目一",
  status: "annotating",
  total_tasks: 2,
  in_progress_tasks: 1,
  review_tasks: 1,
  completed_tasks: 0,
  annotator: null,
  approved_tasks: 0,
  rejected_tasks: 0,
  progress_pct: 50,
  review_feedback: null,
  reviewed_at: null,
  reviewer: null,
};

const batches = Array.from({ length: 25 }, (_, index) => ({
  ...batch,
  batch_id: `batch-${index + 1}`,
  batch_name: `批次 ${index + 1}`,
  batch_display_id: `B-${String(index + 1).padStart(2, "0")}`,
}));

describe("batch card grids", () => {
  it.each(["annotate", "review"])(
    "virtualizes the complete sorted %s collection and selects items",
    (area) => {
      const onSelect = vi.fn();
      render(
        area === "annotate" ? (
          <BatchCardGrid batches={batches} onSelect={onSelect} />
        ) : (
          <ReviewBatchCardGrid batches={batches} onSelect={onSelect} />
        ),
      );
      expect(screen.getByText("批次 1")).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: /分页/ })).not.toBeInTheDocument();
      expect(screen.getAllByText(/^批次 \d+$/).length).toBeLessThan(25);
      fireEvent.click(screen.getByText("批次 1"));
      expect(onSelect).toHaveBeenCalledWith(batches[0]);
    },
  );

  it("separates annotation stages and distinguishes returned tasks from batch feedback", () => {
    render(
      <BatchCardGrid
        batches={[
          {
            ...batch,
            total_tasks: 15,
            completed_tasks: 1,
            review_tasks: 2,
            in_progress_tasks: 3,
            rejected_tasks: 4,
            review_feedback: "上一轮的整批反馈",
          },
        ]}
        onSelect={vi.fn()}
      />,
    );
    for (const label of ["已通过 1", "待审核 2", "标注中 3", "待重做 4", "未开始 5"]) {
      expect(screen.getByText(label)).toBeVisible();
    }
    expect(screen.queryByText("上一轮的整批反馈")).not.toBeInTheDocument();
  });

  it("shows feedback from a batch return even without individually rejected tasks", () => {
    render(
      <BatchCardGrid
        batches={[{ ...batch, status: "rejected", review_feedback: "请补全车轮边界" }]}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByText("请补全车轮边界")).toBeVisible();
    expect(screen.queryByText(/待重做/)).not.toBeInTheDocument();
  });

  it("shows outstanding submissions separately from review and approval", () => {
    render(
      <ReviewBatchCardGrid
        batches={[{ ...batch, total_tasks: 9, review_tasks: 2, completed_tasks: 3 }]}
        onSelect={vi.fn()}
      />,
    );
    for (const label of ["待审核 2", "已通过 3", "待提交 4"]) {
      expect(screen.getByText(label)).toBeVisible();
    }
  });
});
