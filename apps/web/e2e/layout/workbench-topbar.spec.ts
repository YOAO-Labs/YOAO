import { expect, test, type Locator } from "@playwright/test";

const fixture = "/e2e/fixtures/workbench-topbar.html";

async function expectUniformText(bar: Locator) {
  const result = await bar.evaluate((root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const mismatches: Array<{ label: string; fontSize: string; lineHeight: string }> = [];
    let count = 0;

    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const element = text.parentElement;
      const label = text.textContent?.trim();
      if (!label || !element?.checkVisibility({ visibilityProperty: true })) continue;
      if (
        element.closest("option") ||
        element.closest('[data-testid="notifications-unread-badge"]')
      ) {
        continue;
      }
      count += 1;
      const { fontSize, lineHeight } = getComputedStyle(element);
      const isMetric = Boolean(element.closest('[data-testid="reviewer-mini-panel"]'));
      if (
        fontSize !== (isMetric ? "12px" : "13px") ||
        lineHeight !== (isMetric ? "16px" : "18px")
      ) {
        mismatches.push({ label, fontSize, lineHeight });
      }
    }

    for (const select of root.querySelectorAll<HTMLSelectElement>("select")) {
      if (!select.checkVisibility({ visibilityProperty: true })) continue;
      count += 1;
      const { fontSize } = getComputedStyle(select);
      if (fontSize !== "13px") {
        mismatches.push({
          label: select.getAttribute("aria-label") ?? "select",
          fontSize,
          lineHeight: getComputedStyle(select).lineHeight,
        });
      }
    }

    return { count, mismatches };
  });

  expect(result.count).toBeGreaterThan(0);
  expect(result.mismatches).toEqual([]);
}

async function expectUniformControls(bar: Locator) {
  const result = await bar.evaluate((root) => {
    const elements = new Set<HTMLElement>(
      root.querySelectorAll<HTMLElement>(
        'button, select, [data-slot="badge"], [data-slot="avatar"], [data-testid="reviewer-mini-panel"]',
      ),
    );
    for (const span of root.querySelectorAll<HTMLSpanElement>("span")) {
      if (/^\d+\s*\/\s*\d+$/.test(span.textContent?.trim() ?? "")) {
        elements.add(span);
      }
    }

    const mismatches: Array<{ label: string; height: number }> = [];
    let count = 0;

    for (const element of elements) {
      if (!element.checkVisibility({ visibilityProperty: true })) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0) continue;
      count += 1;
      const height = Math.round(rect.height);
      if (height !== 28) {
        const label =
          element.getAttribute("aria-label") ??
          element.textContent?.trim() ??
          element.tagName.toLowerCase();
        mismatches.push({ label, height });
      }
    }

    return { count, mismatches };
  });

  expect(result.count).toBeGreaterThanOrEqual(8);
  expect(result.mismatches).toEqual([]);
}

async function expectSingleRowLayout(bar: Locator) {
  const result = await bar.evaluate((root) => {
    const outer = root.getBoundingClientRect();
    const elements = new Set<HTMLElement>(
      root.querySelectorAll<HTMLElement>(
        'button, select, [data-slot="badge"], [data-slot="avatar"], [data-testid="reviewer-mini-panel"], span[title], span.mono',
      ),
    );
    for (const span of root.querySelectorAll<HTMLSpanElement>("span")) {
      if (/^\d+\s*\/\s*\d+$/.test(span.textContent?.trim() ?? "")) {
        elements.add(span);
      }
    }

    const visible = Array.from(elements).filter(
      (element) =>
        element.checkVisibility({ visibilityProperty: true }) &&
        element.getBoundingClientRect().width > 0,
    );
    const outside: string[] = [];
    const overlaps: string[] = [];

    visible.forEach((element, index) => {
      const a = element.getBoundingClientRect();
      const labelA = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
      if (a.left < outer.left - 1 || a.right > outer.right + 1) {
        outside.push(labelA);
      }
      visible.slice(index + 1).forEach((other) => {
        if (element.contains(other) || other.contains(element)) return;
        const avatarGroup = element.closest('[data-slot="avatar-group"]');
        if (avatarGroup && avatarGroup === other.closest('[data-slot="avatar-group"]')) return;
        const b = other.getBoundingClientRect();
        if (
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
        ) {
          const labelB = other.getAttribute("aria-label") ?? other.textContent?.trim() ?? "";
          overlaps.push(`${labelA} / ${labelB}`);
        }
      });
    });

    return { height: outer.height, outside, overlaps };
  });

  expect(result.height).toBeLessThanOrEqual(52);
  expect(result.outside).toEqual([]);
  expect(result.overlaps).toEqual([]);
}

test("annotate video topbar keeps uniform text metrics and 28px controls", async ({ page }) => {
  await page.goto(fixture);
  const bar = page.getByTestId("workbench-topbar");

  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 600 });
    await expect(bar).toBeVisible();
    await expect(bar.getByText("T-1036", { exact: true })).toBeVisible();
    await expect(bar.getByText("1 / 1", { exact: true })).toBeVisible();
    await expect(bar.locator('[data-slot="avatar"]')).toBeVisible();
    await expect(bar.getByRole("combobox", { name: "当前视频分段" })).toBeVisible();
    await expect(bar.getByTestId("workbench-submit")).toBeVisible();
    await expect(bar.getByTestId("workbench-skip")).toBeVisible();
    await expect(bar.getByTestId("workbench-ai-tracker")).toBeVisible();
    await expect(bar.getByTestId("workbench-ai-single")).toBeVisible();

    if (width >= 1440) {
      await expect(bar.getByText("P-VIDEO-DEV", { exact: true })).toBeVisible();
      await expect(bar.getByText("AI 预标已就绪", { exact: true })).toBeVisible();
      await expect(bar.getByText("真实城市交通追踪（截图）", { exact: true })).toBeVisible();
      await expect(bar.getByText("tracking_scene.mp4", { exact: true })).toBeVisible();
    } else {
      for (const name of ["返回", "追踪", "单帧", "布局"]) {
        const button = bar.getByRole("button", { name });
        await expect(button).toBeVisible();
        const box = await button.boundingBox();
        expect(Math.round(box?.width ?? 0)).toBe(28);
        expect(Math.round(box?.height ?? 0)).toBe(28);
      }
    }

    await expectUniformText(bar);
    await expectUniformControls(bar);
    await expectSingleRowLayout(bar);
  }
});

test("review topbar keeps uniform text metrics and 28px controls", async ({ page }) => {
  await page.route("**/api/v1/dashboard/reviewer/today-mini", (route) =>
    route.fulfill({ json: { approved_today: 7, rejected_today: 2, avg_review_seconds: 134 } }),
  );
  await page.goto(`${fixture}?review`);
  const bar = page.getByTestId("workbench-topbar");

  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 600 });
    await expect(bar).toBeVisible();
    await expect(bar.getByText("审核模式", { exact: true })).toBeVisible();
    await expect(bar.getByTestId("review-approve")).toBeVisible();
    await expect(bar.getByTestId("review-reject")).toBeVisible();
    await expect(bar.getByText("1 / 1", { exact: true })).toBeVisible();
    await expect(bar.locator('[data-slot="avatar"]')).toBeVisible();

    if (width >= 1440) {
      await expect(bar.getByLabel("今日审核概览").getByText("2m 14s")).toBeVisible();
      await expect(bar.getByText("P-VIDEO-DEV", { exact: true })).toBeVisible();
      await expect(bar.getByText("AI 预标已就绪", { exact: true })).toBeVisible();
    }

    await expectUniformText(bar);
    await expectUniformControls(bar);
    await expectSingleRowLayout(bar);
  }
});
