import { expect, test, type Locator } from "@playwright/test";

const fixture = "/e2e/fixtures/video-playback-overlay.html";

async function bounds(element: Locator) {
  await expect(element).toBeVisible();
  const box = await element.boundingBox();
  if (!box) throw new Error("Visible timeline control has no layout box");
  return box;
}

test("dock sits in-flow at stage bottom; expand/collapse and transport controls work", async ({
  page,
}) => {
  await page.goto(fixture);
  const dock = page.getByTestId("video-playback-dock");
  await expect(dock).toBeVisible();
  const stage = await bounds(page.getByRole("main"));
  const dockBox = await bounds(dock);
  expect(dockBox.y + dockBox.height).toBeCloseTo(stage.y + stage.height, 0);

  const toggle = page.getByTestId("playback-dock-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("playback-dock-timeline")).toBeVisible();
  const tabs = dock.getByRole("tablist", { name: "时间轴视图" });
  expect((await bounds(tabs)).height).toBe(28);
  const ruler = dock.getByText("帧", { exact: true }).locator("..");
  expect((await bounds(ruler)).height).toBe(28);

  const next = dock.getByRole("button", { name: "下一帧", exact: true });
  const play = page.getByTestId("playback-dock-play");
  const nextBox = await bounds(next);
  const playBox = await bounds(play);
  expect(playBox.x + playBox.width).toBeLessThanOrEqual(nextBox.x);
  expect(nextBox.width).toBeGreaterThanOrEqual(24);
  expect(nextBox.height).toBeGreaterThanOrEqual(24);
  await next.click();
  await expect(page.getByTestId("playback-dock-frame-input")).toHaveValue("51");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("playback-dock-timeline")).toBeHidden();
  const collapsed = await bounds(dock);
  const scrubber = await bounds(page.getByTestId("playback-dock-scrubber"));
  expect(collapsed.height).toBe(collapsed.width >= 560 ? 28 : 56);
  expect((await bounds(toggle)).y).toBeCloseTo((await bounds(play)).y, 0);
  expect(scrubber.width).toBeGreaterThanOrEqual(96);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("playback-dock-timeline")).toBeVisible();
});

test("six-digit frame ruler stays legible as the timeline narrows", async ({ page }) => {
  await page.goto(`${fixture}?long`);
  const dock = page.getByTestId("video-playback-dock");
  const timeline = page.getByTestId("playback-dock-timeline");
  await expect(timeline).toBeVisible();

  for (const width of [1024, 640, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(dock).toBeVisible();
    const play = await bounds(page.getByTestId("playback-dock-play"));
    const toggle = await bounds(page.getByTestId("playback-dock-toggle"));
    expect(toggle.y).toBeCloseTo(play.y, 0);
    expect(toggle.x + toggle.width).toBeLessThanOrEqual(width);
  }
  await dock.getByRole("button", { name: "下一帧", exact: true }).click();
  await expect(page.getByTestId("playback-dock-frame-input")).toHaveValue("987654");
});
