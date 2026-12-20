import { switchAwayAndBack } from "../helpers/window-focus";
import { test, expect, type SeedTaskAnnotation } from "../fixtures/seed";

test("快捷键面板：几何、搜索、改绑、冲突与焦点恢复", async ({ page, seed }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const data = await seed.owned();
  await seed.injectToken(page, data.admin_email);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects/${data.project_id}/annotate?task=${data.task_ids[0]}`);

  const trigger = page.getByRole("button", { name: "快捷键", exact: true });
  const boxTool = page.getByTestId("tool-btn-box");
  await expect(boxTool).toBeVisible({ timeout: 30000 });

  await boxTool.click();
  await expect(boxTool).toHaveAttribute("aria-pressed", "true");

  await page.keyboard.press("Shift+Slash");
  const dialog = page.getByTestId("workbench-hotkeys-dialog");
  await expect(dialog).toBeVisible();
  await page.waitForTimeout(300);
  const width = (await dialog.boundingBox())!.width;
  expect(Math.abs(width - 1120)).toBeLessThanOrEqual(2);
  const search = dialog.getByRole("textbox", { name: "搜索快捷键" });
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS("font-size", "13px");
  const tabs = dialog.getByRole("tablist", { name: "快捷键分类" });
  await expect(tabs.getByRole("tab")).toHaveText([
    "常用",
    "绘制与工具",
    "选择与编辑",
    "画布与视角",
    "AI 与审核",
    "播放与轨迹",
    "任务与系统",
    "鼠标操作",
  ]);

  await search.fill("b");
  await expect(boxTool).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByText("矩形框工具", { exact: true })).toBeVisible();

  await search.fill("");
  await tabs.getByRole("tab", { name: "绘制与工具" }).click();
  const boxRow = dialog.locator('[data-hotkey-command="image.tool.box"]');
  await boxRow.scrollIntoViewIfNeeded();
  await boxRow.locator("button").first().click();
  await expect(boxRow.getByText("按下新组合…")).toBeVisible();
  await page.keyboard.press("j");
  await expect(boxRow.getByText(/与「循环人工标注」冲突/)).toBeVisible();
  await expect(boxRow.getByRole("button", { name: "确认" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(boxRow.getByText("按下新组合…")).toHaveCount(0);

  await boxRow.locator("button").first().click();
  await page.keyboard.press("Shift+g");
  const shortcutSaved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/auth/me/preferences") && response.request().method() === "PATCH",
  );
  await boxRow.getByRole("button", { name: "确认" }).click();
  expect((await shortcutSaved).ok()).toBe(true);
  await expect(boxRow.getByText("已自定义")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(boxTool).toBeFocused();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("v");
  await expect(boxTool).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("b");
  await expect(boxTool).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Shift+g");
  await expect(boxTool).toHaveAttribute("aria-pressed", "true");
  await boxTool.focus();
  await expect(page.getByRole("tooltip")).toContainText("Shift+G");

  await trigger.click();
  await expect(dialog).toBeVisible();
  await tabs.getByRole("tab", { name: "绘制与工具" }).click();
  const resetSaved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/auth/me/preferences") && response.request().method() === "PATCH",
  );
  await boxRow.getByRole("button", { name: "恢复默认" }).click();
  expect((await resetSaved).ok()).toBe(true);
  await page.keyboard.press("Escape");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("b");
  await expect(boxTool).toHaveAttribute("aria-pressed", "true");
  await expect(boxTool).toContainText("B");

  await trigger.click();
  await expect(dialog).toBeVisible();
  const changeMode = async (name: string, matchMode: "character" | "physical") => {
    const radio = dialog.getByRole("radio", { name, exact: true });
    const saved = page.waitForResponse((response) => {
      const request = response.request();
      return (
        response.url().endsWith("/auth/me/preferences") &&
        request.method() === "PATCH" &&
        request.postDataJSON()?.workbench?.shortcuts?.matchMode === matchMode
      );
    });
    await radio.click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toEqual({ workbench: { shortcuts: { matchMode } } });
    expect((await response.json()).workbench.shortcuts.matchMode).toBe(matchMode);
    await expect(radio).toBeChecked();
  };
  const pressRussianVPosition = async () => {
    const session = await page.context().newCDPSession(page);
    try {
      for (const type of ["rawKeyDown", "keyUp"] as const) {
        await session.send("Input.dispatchKeyEvent", {
          type,
          key: "м",
          code: "KeyV",
          windowsVirtualKeyCode: 86,
        });
      }
    } finally {
      await session.detach();
    }
  };
  await expect(dialog.getByRole("radio", { name: "字符模式" })).toBeChecked();
  await changeMode("物理键位模式", "physical");
  await page.keyboard.press("Escape");
  await page.reload();
  await trigger.click();
  await expect(dialog.getByRole("radio", { name: "物理键位模式" })).toBeChecked();
  await page.keyboard.press("Escape");
  await boxTool.click();
  await expect(boxTool).toHaveAttribute("aria-pressed", "true");
  await pressRussianVPosition();
  await expect(boxTool).toHaveAttribute("aria-pressed", "false");
  await trigger.click();
  await changeMode("字符模式", "character");
  await page.mouse.click(12, 450);
  await expect(dialog).toBeHidden();
  await boxTool.click();
  await pressRussianVPosition();
  await expect(boxTool).toHaveAttribute("aria-pressed", "true");
  expect(errors).toEqual([]);
});

test("管理页快捷键只执行一次，搜索输入不触发侧栏", async ({ page, seed }) => {
  test.setTimeout(90_000);
  const data = await seed.owned();
  await seed.injectToken(page, data.admin_email);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/dashboard");
  const sidebar = page.getByRole("button", { name: /^(收起|展开)侧边栏$/ });
  await expect(sidebar).toBeVisible({ timeout: 30000 });
  const original = await sidebar.getAttribute("aria-expanded");
  await sidebar.focus();
  await page.keyboard.press("Control+b");
  await expect(sidebar).toHaveAttribute("aria-expanded", String(original !== "true"));
  await page.keyboard.press("Control+b");
  await expect(sidebar).toHaveAttribute("aria-expanded", original!);
  for (let i = 0; i < 2; i++) {
    await sidebar.focus();
    await page.keyboard.press("Control+k");
    const search = page.getByPlaceholder("搜索项目、任务、数据集、成员…");
    await expect(search).toBeFocused();
    await page.keyboard.press("Control+b");
    await page.keyboard.press("Escape");
    await expect(search).toBeHidden();
    await expect(sidebar).toBeFocused();
    await expect(sidebar).toHaveAttribute("aria-expanded", original!);
  }
});

test("视频空格平移、跨标签页松键和恢复后轻按互不串扰", async ({ page, seed }) => {
  test.setTimeout(120_000);
  const data = await seed.owned();
  const video = await seed.videoWebCodecs(data.project_id, { fixture: "h264-issue-context" });
  await seed.injectToken(page, data.admin_email);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/projects/${data.project_id}/annotate?task=${video.task_id}`);
  const stage = page.getByTestId("video-konva-stage");
  const source = page.getByTestId("video-konva-source");
  await expect(stage).toBeVisible({ timeout: 30000 });
  await expect
    .poll(() => source.evaluate((node: HTMLVideoElement) => node.readyState))
    .toBeGreaterThanOrEqual(2);
  await stage.click();
  await expect(source).toHaveJSProperty("paused", true);
  const bounds = (await stage.boundingBox())!;
  const x = bounds.x + bounds.width / 2,
    y = bounds.y + bounds.height / 2;
  await page.keyboard.down("Space");
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y + 15, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up("Space");
  await expect(source).toHaveJSProperty("paused", true);
  await page.keyboard.down("Space");
  await switchAwayAndBack(page);
  await page.keyboard.up("Space");
  await expect(source).toHaveJSProperty("paused", true);
  await page.keyboard.press("Space");
  await expect(source).toHaveJSProperty("paused", false);
  await page.keyboard.press("Space");
  await expect(source).toHaveJSProperty("paused", true);
});

test("图片方向键微调在失焦时仅保存一次，恢复后一次撤销", async ({ page, seed, request }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const data = await seed.owned();
  const taskId = data.task_ids[0];
  await seed.advanceTask({ taskId, toStatus: "pending", annotatorEmail: data.annotator_email });
  const box = await seed.createTaskAnnotation(taskId, data.annotator_email, {
    annotation_type: "bbox",
    tool_unit_id: "bbox",
    class_name: "car",
    geometry: { type: "bbox", x: 0.3, y: 0.3, w: 0.3, h: 0.3 },
  });
  const headers = { Authorization: `Bearer ${await seed.accessToken(data.admin_email)}` };
  const geometry = async () => {
    const response = await request.get(`/api/v1/tasks/${taskId}/annotations`, { headers });
    expect(response.ok()).toBe(true);
    const rows: SeedTaskAnnotation[] = await response.json();
    return rows.find((row) => row.id === box.id)?.geometry;
  };
  expect(await geometry()).toEqual(box.geometry);
  await seed.injectToken(page, data.annotator_email);
  await page.setViewportSize({ width: 1440, height: 1080 });
  await page.goto(`/projects/${data.project_id}/annotate?task=${taskId}`);
  const stage = page.getByTestId("workbench-stage");
  await expect(stage).toHaveAttribute("data-image-ready", "true", { timeout: 30_000 });
  await page.getByTestId(`box-list-item-${box.id}`).click();
  await stage.focus();
  await expect(stage).toHaveAttribute("data-selected-box-count", "1");

  const writes: number[] = [];
  page.on("response", (response) => {
    if (
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname.endsWith(`/annotations/${box.id}`)
    )
      writes.push(response.status());
  });
  await page.keyboard.down("ArrowRight");
  await page.keyboard.down("ArrowRight");
  await switchAwayAndBack(page);
  await expect.poll(() => writes).toEqual([200]);
  await page.keyboard.up("ArrowRight");
  expect(Number((await geometry())?.x)).toBeGreaterThan(Number(box.geometry.x));
  await page.keyboard.press("Control+z");
  await expect.poll(geometry).toEqual(box.geometry);
  await expect.poll(() => writes).toEqual([200, 200]);
  expect(errors).toEqual([]);
});
