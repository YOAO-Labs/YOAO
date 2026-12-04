import { expect, test, type Locator, type Page } from "@playwright/test";

const fixture = "/e2e/fixtures/scrollbar-layout.html";
const panels = ["utility-y", "utility-both", "module-history", "module-command", "textarea"];

async function geometry(target: Locator) {
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      x: box.x,
      width: box.width,
      clientWidth: element.clientWidth,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      lane: (element as HTMLElement).offsetWidth - element.clientWidth,
    };
  });
}

async function toggle(page: Page, long: boolean) {
  const button = page.getByRole("button", { name: "切换内容长度", exact: true });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", String(long));
}

async function scrollAt(page: Page, x: number, y: number) {
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, 300);
  await page.evaluate(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    return promise;
  });
}

test.beforeEach(async ({ page }) => {
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => route.abort(),
  );
});

test("overlay panels and native textareas keep their content width as overflow changes", async ({
  page,
}) => {
  await page.goto(fixture);
  await expect(page.getByTestId("utility-y")).toBeVisible();
  const initial = await Promise.all(panels.map((id) => geometry(page.getByTestId(id))));
  for (const [i, id] of panels.entries()) {
    if (id === "textarea") expect(initial[i].lane, id).toBeGreaterThan(0);
    else expect(initial[i].lane, id).toBe(0);
  }
  await toggle(page, true);
  for (const [index, id] of panels.entries()) {
    const long = await geometry(page.getByTestId(id));
    expect(long.clientWidth, id).toBe(initial[index].clientWidth);
    expect(long.scrollHeight, id).toBeGreaterThan(long.clientHeight);
    expect(
      await page.getByTestId(id).evaluate((element) => {
        element.scrollTop = 60;
        return element.scrollTop;
      }),
      id,
    ).toBeGreaterThan(0);
  }
  await toggle(page, false);
  for (const [index, id] of panels.entries()) {
    expect((await geometry(page.getByTestId(id))).clientWidth, id).toBe(initial[index].clientWidth);
  }
});

test("the custom viewport scrolls by keyboard and by dragging its thumb", async ({ page }) => {
  await page.goto(fixture);
  await toggle(page, true);
  const viewport = page.getByTestId("custom-scroll");
  const scrollTop = () => viewport.evaluate((node) => node.scrollTop);
  await viewport.press("PageDown");
  await expect.poll(scrollTop).toBeGreaterThan(0);
  await viewport.press("Home");
  await expect.poll(scrollTop).toBe(0);
  await viewport.hover();
  const thumb = viewport.locator(".os-scrollbar-vertical .os-scrollbar-handle");
  await expect(thumb).toBeVisible();
  const box = await thumb.boundingBox();
  if (!box) throw new Error("Scrollbar thumb is not visible");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 30, { steps: 5 });
  await page.mouse.up();
  await expect.poll(scrollTop).toBeGreaterThan(0);
});

test("horizontal and custom scrollbar surfaces keep their full width", async ({ page }) => {
  await page.goto(fixture);
  const overlay = page.getByTestId("custom-scroll");
  await expect(overlay).toBeVisible();
  const before = await geometry(overlay);
  expect(before.lane).toBe(0);
  expect((await geometry(page.getByTestId("hidden-scroll"))).lane).toBe(0);
  const horizontal = page.getByTestId("horizontal");
  const beforeHorizontal = await geometry(horizontal);
  expect(beforeHorizontal.lane).toBe(0);
  await toggle(page, true);
  expect((await geometry(overlay)).clientWidth).toBe(before.clientWidth);
  expect((await geometry(overlay)).lane).toBe(0);
  expect((await geometry(page.getByTestId("hidden-scroll"))).lane).toBe(0);
  expect((await geometry(horizontal)).clientHeight).toBe(beforeHorizontal.clientHeight);
  expect((await horizontal.boundingBox())!.height).toBe(beforeHorizontal.clientHeight);
  await horizontal.hover();
  const track = horizontal.locator(".os-scrollbar-horizontal .os-scrollbar-track");
  await track.click({ position: { x: (await track.boundingBox())!.width - 6, y: 2 } });
  await expect.poll(() => horizontal.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await toggle(page, false);
  expect(await geometry(horizontal)).toEqual(beforeHorizontal);
});

test("document scrolling and modal scroll lock keep their width under the deployed style policy", async ({
  page,
}) => {
  const path = `${fixture}?surface=document`;
  await page.route(`**${path}`, async (route) => {
    const response = await route.fetch();
    const nonce = "bGF5b3V0";
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        "Content-Security-Policy": `style-src 'self' 'nonce-${nonce}'`,
      },
      body: (await response.text()).replaceAll("__CSP_NONCE__", nonce),
    });
  });
  await page.goto(path);
  const document = page.getByTestId("document");
  const dialog = page.getByRole("dialog");
  await expect(document).toBeVisible();
  const before = await geometry(document);
  await toggle(page, true);
  await expect(page.locator("body > .os-scrollbar-vertical .os-scrollbar-handle")).toBeVisible();
  expect(await page.locator("html").evaluate((el) => innerWidth - el.clientWidth)).toBe(0);
  expect((await geometry(document)).width).toBe(before.width);
  expect((await geometry(document)).x).toBe(before.x);
  await toggle(page, false);
  await page.getByRole("button", { name: "打开弹窗", exact: true }).click();
  await expect(dialog).toBeVisible();
  expect((await geometry(document)).width).toBe(before.width);
  expect((await geometry(document)).x).toBe(before.x);
  const modalBefore = await geometry(page.getByTestId("modal-content"));
  await page.getByRole("button", { name: "切换弹窗内容长度", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换弹窗内容长度" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await scrollAt(page, 2, 2);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect((await geometry(page.getByTestId("modal-content"))).clientWidth).toBe(
    modalBefore.clientWidth,
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await scrollAt(page, 2, 2);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect((await geometry(document)).width).toBe(before.width);
  expect((await geometry(document)).x).toBe(before.x);
  await page.getByRole("button", { name: "打开弹窗", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeFocused();
  expect((await geometry(document)).width).toBe(before.width);
  expect((await geometry(document)).x).toBe(before.x);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

for (const surface of ["shell", "workbench"] as const) {
  test(`${surface} keeps the browser viewport and canvas free of an extra outer gutter`, async ({
    page,
  }) => {
    await page.goto(`${fixture}?surface=${surface}`);
    const panel = page.getByTestId(surface === "shell" ? "shell-main" : "workbench-panel");
    await expect(panel).toBeVisible();
    const before = await geometry(panel);
    const canvasBefore =
      surface === "workbench" ? await geometry(page.getByTestId("canvas")) : null;
    expect(
      await page.evaluate(
        () => innerWidth - document.documentElement.getBoundingClientRect().width,
      ),
    ).toBe(0);
    await toggle(page, true);
    const long = await geometry(panel);
    expect(long.clientWidth).toBe(before.clientWidth);
    expect(long.scrollHeight).toBeGreaterThan(long.clientHeight);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0);
    if (canvasBefore) expect(await geometry(page.getByTestId("canvas"))).toEqual(canvasBefore);
    await page.getByRole("button", { name: "打开弹窗", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    const rect = await panel.boundingBox();
    if (!rect) throw new Error("背景面板不可见");
    const x = rect.x + rect.width - 8;
    const y = rect.y + rect.height / 2;
    await scrollAt(page, x, y);
    expect(await panel.evaluate((element) => element.scrollTop)).toBe(0);
    expect((await geometry(panel)).clientWidth).toBe(before.clientWidth);
    if (canvasBefore) expect(await geometry(page.getByTestId("canvas"))).toEqual(canvasBefore);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await scrollAt(page, x, y);
    await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await toggle(page, false);
    expect((await geometry(panel)).clientWidth).toBe(before.clientWidth);
  });
}

for (const role of ["super_admin", "project_admin"] as const) {
  test(`dashboard ${role} scrolls at the viewport edge without shifting the list`, async ({
    page,
  }, testInfo) => {
    if (testInfo.project.name !== "mobile") {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await page.goto(`/e2e/fixtures/dashboard-list-layout.html?role=${role}`);
    const main = page.getByRole("main");
    const leading =
      role === "super_admin"
        ? page.getByLabel("状态", { exact: true })
        : page.getByRole("heading", { name: "我的项目" });
    const trailing = page.getByRole("button", { name: "切换到网格视图" });
    const table = page.getByRole("table");
    const checkEdges = async () => {
      await expect(table.getByRole("row").nth(1)).toBeVisible();
      const { left, right, headerText, rowContent, vertical, horizontal, pageWidth } =
        await table.evaluate((element: HTMLTableElement) => {
          const scroller = element.parentElement!;
          const { left } = scroller.getBoundingClientRect();
          const header = element.tHead!.rows[0].cells[0];
          const text = document.createRange();
          text.selectNodeContents(header);
          return {
            left,
            right: left + scroller.clientWidth,
            headerText: text.getBoundingClientRect().left,
            rowContent:
              element.tBodies[0].rows[0].cells[0].firstElementChild!.getBoundingClientRect().left,
            vertical: scroller.scrollHeight - scroller.clientHeight,
            horizontal: scroller.scrollWidth - scroller.clientWidth,
            pageWidth: document.documentElement.scrollWidth,
          };
        });
      expect((await page.getByRole("heading", { level: 1 }).boundingBox())!.x).toBeCloseTo(left, 1);
      const stats = (await page.locator('[data-slot="stat-strip"]').boundingBox())!;
      expect(stats.x).toBeCloseTo(left, 1);
      expect(stats.x + stats.width).toBeCloseTo(right, 1);
      expect((await leading.boundingBox())!.x, "leading control to list outer edge").toBeCloseTo(
        left,
        1,
      );
      const last = (await trailing.boundingBox())!;
      expect(last.x + last.width, "trailing control to list outer edge").toBeCloseTo(right, 1);
      expect(headerText).toBeGreaterThan(left);
      expect(rowContent).toBeCloseTo(headerText, 1);
      expect(pageWidth).toBe(page.viewportSize()!.width);
      expect(vertical).toBe(0);
      const shell = await geometry(main);
      expect(shell.x + shell.width).toBeCloseTo(page.viewportSize()!.width, 1);
      expect(shell.lane).toBe(0);
      return { left, right, overflow: shell.scrollHeight - shell.clientHeight, horizontal };
    };

    const short = await checkEdges();
    if (testInfo.project.name !== "mobile") expect(short.overflow).toBe(0);
    await toggle(page, true);
    await expect(table.getByRole("row")).toHaveCount(21);
    const long = await checkEdges();
    expect(long.overflow).toBeGreaterThan(short.overflow);
    if (testInfo.project.name !== "mobile") {
      expect(long.horizontal, "laptop width keeps the action column visible").toBe(0);
      await expect(page.getByRole("button", { name: "样例项目 1的更多操作" })).toBeInViewport();
    }
    expect([long.left, long.right]).toEqual([short.left, short.right]);

    await table.getByRole("columnheader", { name: "项目", exact: true }).hover();
    const bar = main.locator(":scope > .os-scrollbar-vertical");
    await expect(bar).toBeVisible();
    const barBox = (await bar.boundingBox())!;
    expect(barBox.x + barBox.width).toBeCloseTo(page.viewportSize()!.width, 1);
    const beforeWheel = await main.evaluate((element) => element.scrollTop);
    await page.mouse.wheel(0, 620);
    await expect
      .poll(() => main.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(beforeWheel);
    await expect
      .poll(async () => {
        const head = await table
          .getByRole("columnheader", { name: "项目", exact: true })
          .boundingBox();
        const shell = await main.boundingBox();
        return Math.abs(head!.y - shell!.y);
      })
      .toBeLessThan(2);

    if (testInfo.project.name === "mobile") {
      expect(long.horizontal).toBeGreaterThan(0);
      await page.setViewportSize({ width: 320, height: 844 });
      expect((await checkEdges()).horizontal).toBeGreaterThan(0);
      const tableRegion = page.getByRole("region", { name: "项目表格" });
      await tableRegion.focus();
      const before = await trailing.boundingBox();
      await tableRegion.press("ArrowRight");
      await expect
        .poll(() => tableRegion.evaluate((element) => element.scrollLeft))
        .toBeGreaterThan(0);
      expect(await trailing.boundingBox()).toEqual(before);
    }
  });
}
