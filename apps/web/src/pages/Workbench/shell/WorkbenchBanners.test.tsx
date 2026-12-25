import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { createDataManagerTask } from "@/test/dataManagerApi";
import { renderWithProviders } from "@/test/renderWithProviders";
import { Topbar } from "./Topbar";
import { WorkbenchBanners } from "./WorkbenchBanners";

it.each([
  { status: "review", action: "撤回提交", notice: "已提交质检 · 等待审核" },
  { status: "completed", action: "继续编辑", notice: "已通过审核 · 任务已锁定" },
] as const)("标注任务 $status 只在顶栏提供一次$action", async ({ status, action, notice }) => {
  const task = createDataManagerTask({ status });
  const edit = vi.fn();
  renderWithProviders(
    <>
      <Topbar
        projectName="道路标注"
        projectDisplayId="P-1"
        task={task}
        taskIdx={0}
        taskTotal={1}
        aiRunning={false}
        isSubmitting={false}
        onShowHotkeys={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onSubmit={vi.fn()}
        canWithdraw={status === "review"}
        canReopen={status === "completed"}
        onWithdraw={edit}
        onReopen={edit}
      />
      <WorkbenchBanners mode="annotate" task={task} lockError={null} />
    </>,
  );
  expect(screen.getByText(notice)).toBeVisible();
  expect(screen.queryByText("审核模式")).toBeNull();
  const button = screen.getByRole("button", { name: action });
  const topbar = within(screen.getByTestId("workbench-topbar"));
  expect(topbar.getByRole("button", { name: action })).toBe(button);
  await userEvent.setup().click(button);
  expect(edit).toHaveBeenCalledOnce();
});

it("未填写补充说明时也能看到退回类型，接受退回后继续显示返修原因", async () => {
  const run = vi.fn();
  const task = createDataManagerTask({ status: "rejected", reject_reason_type: "wrong_label" });
  const { rerender } = renderWithProviders(
    <WorkbenchBanners
      mode="annotate"
      task={task}
      lockError={null}
      acceptRejection={{ pending: false, run }}
    />,
  );
  expect(screen.getByText(/类别错误/)).toBeVisible();
  await userEvent.setup().click(screen.getByRole("button", { name: "接受退回开始重做" }));
  expect(run).toHaveBeenCalledOnce();
  rerender(
    <WorkbenchBanners mode="annotate" task={{ ...task, status: "in_progress" }} lockError={null} />,
  );
  expect(screen.getByText(/重做中/)).toHaveTextContent("类别错误");
  expect(screen.queryByRole("button", { name: "接受退回开始重做" })).toBeNull();
});

it("个人版完成态不伪造审核提示，隐藏审核与退回横幅，并提示双窗口接管冲突", () => {
  const completedTask = createDataManagerTask({ status: "completed", reopened_count: 1 });
  const { rerender } = renderWithProviders(
    <WorkbenchBanners
      mode="annotate"
      isPersonal
      task={completedTask}
      lockError="该任务已在其他窗口打开并接管编辑"
      lockConflict={{
        reason: "task_lock_taken_over",
        message: "该任务已在其他窗口打开并接管编辑权",
      }}
    />,
  );
  expect(screen.getByText("已完成 · 任务已锁定")).toBeVisible();
  expect(screen.queryByText(/已通过审核/)).toBeNull();
  expect(screen.getByText("该任务已在其他窗口打开并接管编辑权")).toBeVisible();

  rerender(
    <WorkbenchBanners
      mode="annotate"
      isPersonal
      task={createDataManagerTask({ status: "review" })}
      lockError={null}
    />,
  );
  expect(screen.queryByText(/等待审核/)).toBeNull();
});
