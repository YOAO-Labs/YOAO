import { expect, test, type Locator, type Page } from "@playwright/test";

const fixture = "/e2e/fixtures/scrollbar-layout.html";
const nativePanels = ["utility-y", "utility-both", "module-history", "module-command", "textarea"];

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

test.beforeEach(async ({ page }) => {
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => route.abort(),
  );
});

test("native panels and textareas keep content width when scrolling starts and stops", async ({
  page,
}) => {
  await page.goto(fixture);
  await expect(page.getByTestId("utility-y")).toBeVisible();
  const initial = await Promise.all(nativePanels.map((id) => geometry(page.getByTestId(id))));
  expect(initial[0].lane).toBeGreaterThan(0);
  await toggle(page, true);
  for (const [index, id] of nativePanels.entries()) {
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
  for (const [index, id] of nativePanels.entries()) {
    expect((await geometry(page.getByTestId(id))).clientWidth, id).toBe(initial[index].clientWidth);
  }
});

test("horizontal and custom scrollbar surfaces keep their full width", async ({ page }) => {
  await page.goto(fixture);
  const overlay = page.locator('[data-slot="scroll-area-viewport"]');
  await expect(overlay).toBeVisible();
  const before = await geometry(overlay);
  expect(before.lane).toBe(0);
  expect((await geometry(page.getByTestId("hidden-scroll"))).lane).toBe(0);
  expect((await geometry(page.getByTestId("horizontal"))).lane).toBe(0);
  await toggle(page, true);
  expect((await geometry(overlay)).clientWidth).toBe(before.clientWidth);
  expect((await geometry(overlay)).lane).toBe(0);
  expect((await geometry(page.getByTestId("hidden-scroll"))).lane).toBe(0);
  expect(
    await page.getByTestId("horizontal").evaluate((element) => {
      element.scrollLeft = 80;
      return element.scrollLeft;
    }),
  ).toBeGreaterThan(0);
});

test("standalone document width stays stable with root scrolling and modal scroll lock", async ({
  page,
}) => {
  await page.goto(`${fixture}?surface=document`);
  const document = page.getByTestId("document");
  const body = page.locator("body");
  const dialog = page.getByRole("dialog");
  await expect(document).toBeVisible();
  const before = await geometry(document);
  await toggle(page, true);
  expect((await geometry(document)).width).toBe(before.width);
  expect((await geometry(document)).x).toBe(before.x);
  await toggle(page, false);
  await page.getByRole("button", { name: "打开弹窗", exact: true }).click();
  await expect(body).toHaveAttribute("data-scroll-locked", "1");
  expect((await geometry(document)).width).toBe(before.width);
  expect((await geometry(document)).x).toBe(before.x);
  const modalBefore = await geometry(page.getByTestId("modal-content"));
  await page.getByRole("button", { name: "切换弹窗内容长度", exact: true }).click();
  await expect(page.getByRole("button", { name: "切换弹窗内容长度" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect((await geometry(page.getByTestId("modal-content"))).clientWidth).toBe(
    modalBefore.clientWidth,
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(body).not.toHaveAttribute("data-scroll-locked");
  expect((await geometry(document)).width).toBe(before.width);
  expect((await geometry(document)).x).toBe(before.x);
  await page.getByRole("button", { name: "打开弹窗", exact: true }).click();
  await expect(body).toHaveAttribute("data-scroll-locked", "1");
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
    await expect(page.locator("body")).toHaveAttribute("data-scroll-locked", "1");
    expect((await geometry(panel)).clientWidth).toBe(before.clientWidth);
    if (canvasBefore) expect(await geometry(page.getByTestId("canvas"))).toEqual(canvasBefore);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await toggle(page, false);
    expect((await geometry(panel)).clientWidth).toBe(before.clientWidth);
  });
}

for (const role of ["super_admin", "project_admin"] as const) {
  test(`dashboard ${role} aligns controls to the list outer edges`, async ({ page }, testInfo) => {
    await page.goto(`/e2e/fixtures/dashboard-list-layout.html?role=${role}`);
    const leading =
      role === "super_admin"
        ? page.getByLabel("状态", { exact: true })
        : page.getByRole("heading", { name: "我的项目" });
    const trailing = page.getByRole("button", { name: "切换到网格视图" });
    const table = page.getByRole("table");
    const checkEdges = async () => {
      await expect(table.getByRole("row").nth(1)).toBeVisible();
      const { left, right, headerText, rowContent, gutter, overflow, horizontal, pageWidth } =
        await table.evaluate((element: HTMLTableElement) => {
          const scroller = element.parentElement!;
          const viewport = scroller.parentElement!;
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
            gutter: viewport.offsetWidth - viewport.clientWidth,
            overflow: viewport.scrollHeight - viewport.clientHeight,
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
      expect(gutter).toBeGreaterThan(0);
      return { left, right, overflow, horizontal };
    };

    const short = await checkEdges();
    if (testInfo.project.name !== "mobile") expect(short.overflow).toBe(0);
    await toggle(page, true);
    await expect(table.getByRole("row")).toHaveCount(21);
    const long = await checkEdges();
    expect(long.overflow).toBeGreaterThan(short.overflow);
    expect([long.left, long.right]).toEqual([short.left, short.right]);

    if (testInfo.project.name === "mobile") {
      expect(long.horizontal).toBeGreaterThan(0);
      await page.setViewportSize({ width: 320, height: 844 });
      expect((await checkEdges()).horizontal).toBeGreaterThan(0);
      const before = await trailing.boundingBox();
      const scrollLeft = await table.evaluate((element) => {
        const scroller = element.parentElement!;
        scroller.scrollLeft = scroller.scrollWidth;
        return scroller.scrollLeft;
      });
      expect(scrollLeft).toBeGreaterThan(0);
      expect(await trailing.boundingBox()).toEqual(before);
    }
  });
}
