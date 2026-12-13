import { expect, test, type Locator } from "@playwright/test";

async function expectSingleRow(row: Locator) {
  await expect(row).toBeVisible();
  const { height, overflow } = await row.evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    overflow: el.scrollWidth - el.clientWidth,
  }));
  expect(height).toBe(32);
  expect(overflow).toBe(0);
}

test("任务、AI 候选和人工标注在面板收窄再展开后保持单行，操作仍可用", async ({ page }) => {
  await page.goto("/e2e/fixtures/workbench-queues.html");
  const task = page.locator('[aria-current="true"]');
  const candidate = page.getByTestId("box-list-item-ai");
  const manual = page.getByTestId("box-list-item-manual");
  const aiHeading = page.getByText("AI 待审", { exact: true });
  const manualHeading = page.getByText("人工", { exact: true });
  const file = page.getByTitle(/站台北侧_.*0042\.webp$/);
  const category = candidate.getByTitle("站台边缘等待区域中的通勤车辆");
  await expect(page.getByText("任务队列", { exact: true })).toHaveCount(0);
  await expect(page.getByText("批次", { exact: true })).toHaveCount(0);
  await expect(page.getByText("来源", { exact: true })).toHaveCount(0);
  await page.getByTestId("inspector-filter-toggle").click();
  await expect(
    page.getByTestId("inspector-filter-panel").getByRole("group", { name: "预测来源筛选" }),
  ).toBeVisible();
  await page.getByTestId("inspector-filter-toggle").click();
  for (const width of [1440, 640, 400, 1440]) {
    await page.setViewportSize({ width, height: width === 400 ? 240 : 540 });
    for (const row of [task, candidate, manual]) await expectSingleRow(row);
    for (const id of ["inspector-utility-bar", "section-header-ai", "section-header-manual"]) {
      expect((await page.getByTestId(id).boundingBox())?.height).toBe(28);
    }
    expect((await task.boundingBox())!.x).toBeGreaterThanOrEqual(12);
    for (const [row, heading] of [
      [candidate, aiHeading],
      [manual, manualHeading],
    ] as const) {
      expect((await row.boundingBox())!.x).toBeGreaterThan((await heading.boundingBox())!.x);
    }
    await expect(candidate.getByRole("button", { name: "更多操作" })).toBeInViewport();
    const compactFile = file.getByText(/^站[^…]*…[^…]*p$/);
    const compactClass = category.getByText(/^站[^…]*…[^…]*辆$/);
    if (width < 1440) {
      await expect(compactFile).toBeVisible();
      await expect(compactClass).toBeVisible();
    } else {
      await expect(compactFile).toHaveCount(0);
      await expect(compactClass).toHaveCount(0);
      await expect(
        category.getByText("站台边缘等待区域中的通勤车辆", { exact: true }),
      ).toBeVisible();
    }
    const first = await page.getByTitle("街景.png").boundingBox();
    expect((await file.boundingBox())!.y - first!.y).toBe(32);
    if (width === 400) {
      await file.click();
      await expect(task.getByTitle("TASK-2026-东区采集-042")).toBeVisible();
      await expect(task.getByTitle("待审核 · 已锁定")).toBeInViewport();
      await expect(candidate.getByTitle(/站台北侧[\s\S]*终点 · 小雨$/)).toBeInViewport();
      await expect(candidate.getByText("91%", { exact: true })).toBeInViewport();
      await candidate.getByRole("button", { name: "更多操作" }).click();
      await expect(candidate.getByRole("button", { name: "采纳预测" })).toBeInViewport();
    }
  }
  await candidate.getByRole("button", { name: "采纳预测" }).click();
  await expect(candidate.getByText("采纳", { exact: true })).toBeVisible();
  await expectSingleRow(candidate);
});

test("视频框和 Mask 轨迹在窄栏可选中和操作，不增加行高", async ({ page }) => {
  await page.goto("/e2e/fixtures/workbench-queues.html?video");
  const track = page.getByTestId("video-track-row");
  const mask = page.getByTestId("video-mask-track-mask");
  const maskRow = page.locator("[data-selected]").filter({ has: mask });
  for (const width of [1440, 400, 1440]) {
    await page.setViewportSize({ width, height: 420 });
    await expectSingleRow(track);
    await expectSingleRow(maskRow);
    if (width === 400) {
      await expect(mask.getByText(/^站[^…]*…[^…]*码$/)).toBeVisible();
      await track.click();
      await expect(track).toHaveAttribute("aria-selected", "true");
      await expect(track.getByTestId("track-keyframe-source-strip")).toBeInViewport();
      await mask.click();
      await expect(mask).toHaveAttribute("aria-pressed", "true");
      await maskRow.getByTitle("隐藏轨迹").click();
      await expect(maskRow.getByTitle("显示轨迹")).toBeInViewport();
    }
  }
});
