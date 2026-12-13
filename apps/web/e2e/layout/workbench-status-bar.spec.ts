import { expect, test, type Locator } from "@playwright/test";

const fixture = "/e2e/fixtures/workbench-status-bar.html";

async function expectUniformText(row: Locator) {
  await expect(row.getByText("AI 待审", { exact: true })).toBeVisible();
  expect((await row.boundingBox())?.height).toBe(28);
  const mismatches = await row.evaluate((root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const found = [];
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const element = text.parentElement;
      const label = text.textContent?.trim();
      if (!label || !element?.checkVisibility({ visibilityProperty: true })) continue;
      const { fontSize, lineHeight } = getComputedStyle(element);
      if (fontSize !== "12px" || lineHeight !== "16px") found.push({ label, fontSize, lineHeight });
    }
    return found;
  });
  expect(mismatches).toEqual([]);
}

test("current tool, shortcut, and status counts share one text size and line height", async ({
  page,
}) => {
  await page.goto(fixture);
  const row = page.getByTestId("workbench-status-bar");
  for (const label of ["选择", "V", "车辆"]) {
    await expect(row.getByText(label, { exact: true })).toBeVisible();
  }
  await expectUniformText(row);
  await row.getByRole("button", { name: "收起操作提示" }).click();
  await expect(row.getByRole("button", { name: /展开.*手势操作提示/ })).toBeVisible();
  await expectUniformText(row);
});

test("offline actions and errors keep the status row typography", async ({ page }) => {
  await page.goto(`${fixture}?offline`);
  const row = page.getByTestId("workbench-status-bar");
  for (const label of ["同步失败", "分段租约已过期", "锁已过期", "离线"]) {
    await expect(row.getByText(label, { exact: true })).toBeVisible();
  }
  await expectUniformText(row);
});

test("review status bar stays passive and preserves status text metrics", async ({ page }) => {
  await page.goto(`${fixture}?review`);
  const row = page.getByTestId("workbench-status-bar");
  await expect(row.getByRole("radio", { name: "叠加" })).toHaveCount(0);
  await expectUniformText(row);
});
