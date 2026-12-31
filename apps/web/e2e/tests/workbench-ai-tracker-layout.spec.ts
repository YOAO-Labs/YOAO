import { nativeTrackerOption } from "../fixtures/tracker-options";
import { panelCommand } from "../fixtures/workbench-panel-actions";
import { layoutCommand, openLayoutSettings } from "../helpers/workbench-layout";
import type { Page } from "@playwright/test";
import { expect, test, type SeedData } from "../fixtures/seed";

async function trackerCapabilities(page: Page, data: SeedData) {
  const backend = `**/api/v1/projects/${data.project_id}/ml-backends/${data.ml_backend_id}`;
  const model = {
    id: "e2e-layout-tracker",
    display_name: "E2E layout tracker",
    task: "tracker",
    model_family: "sam2",
    composition: "atom",
    is_interactive: false,
    supported_prompts: ["point", "bbox", "correction_frame"],
    supported_inputs: ["video", "point_prompt", "bbox_prompt", "mask_prompt"],
    supported_geometric_outputs: ["mask"],
    supported_trackers: ["sam2_video"],
    max_window_frames: 16,
    resource_profile: { device: "cpu", batchable: false },
  };
  for (const endpoint of ["setup", "capabilities"]) {
    await page.route(`${backend}/${endpoint}`, (route) =>
      route.fulfill({
        json: {
          name: "E2E layout capabilities",
          version: "1",
          models: [model],
          tracker_options: [
            { ...nativeTrackerOption, model_id: model.id, label: model.display_name },
          ],
        },
      }),
    );
  }
}

async function savedVideoWorkspace(page: Page) {
  const token = await page.evaluate(() => localStorage.getItem("token"));
  const response = await page.request.get("/api/v1/auth/me/preferences", {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).workbench.layout.workspace.contexts["annotate:video"];
}

test("AI 范围预览仅随实际可见的追踪面板显示", async ({ page, seed }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("response", (response) => {
    if (response.url().includes("/api/") && response.status() >= 400)
      errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  const data = await seed.owned();
  const video = await seed.videoTask(data.project_id);
  await trackerCapabilities(page, data);
  await seed.injectToken(page, data.admin_email);
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(`/projects/${data.project_id}/annotate?task=${video.task_id}`);
  const stage = page.getByTestId("video-konva-stage");
  await expect(stage).toBeVisible({ timeout: 30_000 });
  await layoutCommand(page, "视频追踪布局");
  const tracker = page.getByTestId("video-tracker-propagate-dialog");
  const wrapper = page.locator('[data-workbench-panel="video-tracker"]');
  const propagationLane = page.getByTestId("playback-dock-lane-range:propagation");
  const toggle = page.getByTestId("playback-dock-toggle");
  const playButton = page.getByTestId("playback-dock-play");
  await expect(tracker).toBeVisible();
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(propagationLane).toBeVisible();
  await page.getByRole("button", { name: "下一帧", exact: true }).click();
  const frame = await stage.getAttribute("data-video-frame-index");
  await page.getByRole("tab", { name: "标注详情", exact: true }).click();
  await expect(wrapper).toHaveAttribute("aria-hidden", "true");
  await expect(tracker).toHaveCount(1);
  await expect(propagationLane).toHaveCount(0);
  await page.getByRole("button", { name: "下一帧", exact: true }).click();
  await expect(stage).not.toHaveAttribute("data-video-frame-index", frame!);
  await expect(propagationLane).toHaveCount(0);
  const pausedFrame = await stage.getAttribute("data-video-frame-index");
  await playButton.click();
  await expect(stage).not.toHaveAttribute("data-video-frame-index", pausedFrame!);
  await playButton.click();
  await expect(propagationLane).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(propagationLane).toHaveCount(0);

  await page.getByRole("tab", { name: "视频追踪", exact: true }).click();
  await expect(propagationLane).toBeVisible();
  await page.getByTestId("video-tool-btn-select").click();
  await stage.click();
  await expect(propagationLane).toBeVisible();
  await panelCommand(page, "视频追踪", "隐藏面板");
  await expect(propagationLane).toHaveCount(0);
  await page.getByTestId("workbench-ai-tracker").click();
  await expect(propagationLane).toBeVisible();
  expect(errors).toEqual([]);
});

test("图片 AI 审阅预设显示单图 AI 面板，图片上下文不暴露视频追踪", async ({ page, seed }) => {
  const data = await seed.owned();
  await trackerCapabilities(page, data);
  await seed.injectToken(page, data.admin_email);
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(`/projects/${data.project_id}/annotate?task=${data.task_ids[0]}`);
  await expect(page.getByTestId("workbench-stage")).toBeVisible({ timeout: 30_000 });

  const settings = await openLayoutSettings(page);
  await expect(settings.getByRole("button", { name: "图片 AI 审阅", exact: true })).toBeVisible();
  await settings.locator("summary").filter({ hasText: "面板与高级布局" }).click();
  await expect(settings.getByRole("button", { name: "单图 AI", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "视频追踪", exact: true })).toHaveCount(0);
  await settings.getByRole("button", { name: "图片 AI 审阅", exact: true }).click();
  await expect(settings.getByRole("button", { name: "图片 AI 审阅", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await settings.getByRole("button", { name: "关闭设置", exact: true }).click();

  const aiPanel = page.getByTestId("ai-prediction-popover");
  await expect(aiPanel).toBeVisible();
  await panelCommand(page, "单图 AI", "隐藏面板");
  await expect(aiPanel).toBeHidden();
  await page.getByTestId("workbench-ai-single").click();
  await expect(aiPanel).toBeVisible();
});

test("AI 与视频追踪在同一工作区保留表单状态并持久化面板可见性", async ({ page, seed }) => {
  test.setTimeout(90_000);
  const data = await seed.owned();
  const video = await seed.videoTask(data.project_id);
  await trackerCapabilities(page, data);
  await seed.injectToken(page, data.admin_email);
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(`/projects/${data.project_id}/annotate?task=${video.task_id}`);
  await expect(page.getByTestId("video-konva-stage")).toBeVisible({ timeout: 30_000 });

  await page.getByTestId("workbench-ai-tracker").click();
  const tracker = page.getByTestId("video-tracker-propagate-dialog");
  await expect(tracker).toBeVisible();
  await tracker.getByTestId("tracker-direction-backward").click();
  await expect(tracker.getByTestId("tracker-direction-backward")).toHaveAttribute(
    "aria-checked",
    "true",
  );

  await panelCommand(page, "视频追踪", "隐藏面板");
  await expect(tracker).toBeHidden();
  await page.getByTestId("workbench-ai-tracker").click();
  await expect(tracker).toBeVisible();
  await expect(tracker.getByTestId("tracker-direction-backward")).toHaveAttribute(
    "aria-checked",
    "true",
  );

  await page.getByTestId("workbench-ai-single").click();
  const ai = page.getByTestId("ai-prediction-popover");
  await expect(ai).toBeVisible();
  await expect(tracker).toBeVisible();

  await layoutCommand(page, "视频追踪布局");
  await expect(tracker).toBeVisible();
  await expect(tracker.getByTestId("tracker-direction-backward")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(ai).toBeHidden();

  await page.getByTestId("workbench-ai-single").click();
  await expect(ai).toBeVisible();

  await expect
    .poll(
      async () => {
        const intent = (await savedVideoWorkspace(page))?.snapshot?.visibilityIntent;
        return intent ? { aiTask: intent["ai-task"], videoTracker: intent["video-tracker"] } : null;
      },
      { timeout: 20_000 },
    )
    .toEqual({ aiTask: "shown", videoTracker: "shown" });

  await page.reload();
  await expect(page.getByTestId("video-konva-stage")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("tab", { name: "单帧 AI", exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole("tab", { name: "视频追踪", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "视频追踪", exact: true }).click();
  await expect(page.getByTestId("video-tracker-propagate-dialog")).toBeVisible();
  await page.getByRole("tab", { name: "单帧 AI", exact: true }).click();
  await expect(page.getByTestId("ai-prediction-popover")).toBeVisible();
});
