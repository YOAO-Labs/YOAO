import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test, type SeedAPI } from "../fixtures/seed";

const API_BASE = process.env.PLAYWRIGHT_API_BASE ?? "http://127.0.0.1:8010";

interface PreparedMultimodalLidar {
  adminEmail: string;
  token: string;
  projectId: string;
  projectName: string;
  taskIds: string[];
}

async function prepareMultimodalLidar(
  request: APIRequestContext,
  seed: SeedAPI,
): Promise<PreparedMultimodalLidar> {
  const data = await seed.owned();
  const lidar = await seed.seedLidar();
  const token = await seed.accessToken(data.admin_email);
  const headers = { Authorization: `Bearer ${token}` };

  const projectRes = await request.get(`${API_BASE}/api/v1/projects/${lidar.lidar_project_id}`, {
    headers,
  });
  expect(projectRes.ok(), await projectRes.text()).toBe(true);
  const project = (await projectRes.json()) as {
    name: string;
    tool_bindings: Record<string, unknown>;
  };

  const nextBindings = {
    ...project.tool_bindings,
    bbox: {
      enabled: true,
      classes: [
        { name: "car", order: 0 },
        { name: "pedestrian", order: 1 },
      ],
      attribute_schema: { fields: [] },
    },
    region: {
      enabled: true,
      classes: [
        { name: "car", order: 0 },
        { name: "pedestrian", order: 1 },
      ],
      attribute_schema: { fields: [] },
    },
  };
  const patchRes = await request.patch(`${API_BASE}/api/v1/projects/${lidar.lidar_project_id}`, {
    headers,
    data: { tool_bindings: nextBindings },
  });
  expect(patchRes.ok(), await patchRes.text()).toBe(true);

  return {
    adminEmail: data.admin_email,
    token,
    projectId: lidar.lidar_project_id,
    projectName: project.name,
    taskIds: lidar.lidar_task_ids,
  };
}

async function waitForCamera2DReady(page: Page, role: string) {
  const cameraStage = page.getByTestId("camera-2d-stage");
  await expect(cameraStage).toBeVisible({ timeout: 15_000 });
  await expect(cameraStage).toHaveAttribute("data-camera-role", role);
  const stage = cameraStage.getByTestId("workbench-stage");
  await expect(stage).toHaveAttribute("data-image-ready", "true", { timeout: 15_000 });
  return stage;
}

async function drawCamera2DBox(
  page: Page,
  x: number,
  y: number,
  w: number,
  h: number,
  className = "car",
) {
  const stage = page.getByTestId("camera-2d-stage").getByTestId("workbench-stage");
  const bounds = await stage.boundingBox();
  if (!bounds) throw new Error("camera-2d workbench-stage boundingBox 不可用");

  const createResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /\/api\/v1\/tasks\/[^/]+\/annotations$/.test(response.url()),
    { timeout: 15_000 },
  );

  await page.mouse.move(bounds.x + bounds.width * x, bounds.y + bounds.height * y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * (x + w), bounds.y + bounds.height * (y + h), {
    steps: 6,
  });
  await page.mouse.up();

  const classOption = page
    .locator('[data-testid="manual-creation-popover"], [data-testid="class-picker-popover"]')
    .getByRole("button", { name: className, exact: true });
  if (await classOption.isVisible({ timeout: 1500 }).catch(() => false)) {
    await classOption.click();
  }

  const res = await createResponse;
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()) as {
    id: string;
    sensor_role: string | null;
    track_id: string | null;
    scene_track_id: string | null;
    geometry: { type: string };
  };
}

async function drawCamera2DPolygon(
  page: Page,
  points: ReadonlyArray<readonly [number, number]>,
  className = "pedestrian",
) {
  const stage = page.getByTestId("camera-2d-stage").getByTestId("workbench-stage");
  const bounds = await stage.boundingBox();
  if (!bounds) throw new Error("camera-2d workbench-stage boundingBox 不可用");

  const createResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /\/api\/v1\/tasks\/[^/]+\/annotations$/.test(response.url()),
    { timeout: 15_000 },
  );

  for (let index = 0; index < points.length; index += 1) {
    const [px, py] = points[index];
    await page.mouse.click(bounds.x + bounds.width * px, bounds.y + bounds.height * py);
    await expect(stage).toHaveAttribute("data-polygon-draft-count", String(index + 1));
  }
  await page.keyboard.press("Enter");

  const classOption = page
    .locator('[data-testid="manual-creation-popover"], [data-testid="class-picker-popover"]')
    .getByRole("button", { name: className, exact: true });
  if (await classOption.isVisible({ timeout: 1500 }).catch(() => false)) {
    await classOption.click();
  }

  const res = await createResponse;
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()) as {
    id: string;
    sensor_role: string | null;
    geometry: { type: string };
  };
}

test.describe("multimodal 2D camera annotation workflow", () => {
  test("页签切换、3D | 2D 并排分屏与焦点切换及窄屏自动收起", async ({ page, seed, request }) => {
    test.setTimeout(60_000);
    const env = await prepareMultimodalLidar(request, seed);
    await seed.injectToken(page, env.adminEmail);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/projects/${env.projectId}/annotate?task=${env.taskIds[0]}`);
    await expect(page.getByTestId("pointcloud-stats")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("multimodal-canvas-tab-bar")).toBeVisible();

    const container = page.getByTestId("multimodal-canvas-split-container");
    await expect(container).toHaveAttribute("data-canvas-mode", "3d");
    await expect(page.getByTestId("multimodal-tab-3d")).toBeVisible();
    await expect(page.getByTestId("multimodal-tab-camera_front")).toHaveCount(0);

    await page.getByTestId("multimodal-add-camera-trigger").click();
    await page.getByTestId("multimodal-add-camera-item-camera_front").click();
    await waitForCamera2DReady(page, "camera_front");
    await expect(container).toHaveAttribute("data-canvas-mode", "camera-2d");

    await page.getByTestId("multimodal-add-camera-trigger").click();
    await page.getByTestId("multimodal-add-camera-item-camera_side").click();
    await waitForCamera2DReady(page, "camera_side");

    await page.getByTestId("multimodal-tab-3d").click();
    await expect(container).toHaveAttribute("data-canvas-mode", "3d");

    await page.keyboard.press("Alt+s");
    await expect(container).toHaveAttribute("data-canvas-mode", "split");
    const pane3d = page.getByTestId("multimodal-split-pane-3d");
    const pane2d = page.getByTestId("multimodal-split-pane-2d");
    await expect(pane3d).toHaveAttribute("data-surface-active", "true");
    await expect(pane2d).toHaveAttribute("data-surface-active", "false");

    await page.keyboard.press("Alt+Backquote");
    await expect(pane2d).toHaveAttribute("data-surface-active", "true");
    await expect(pane3d).toHaveAttribute("data-surface-active", "false");

    await page.getByTestId("multimodal-split-toggle").click({ button: "right" });
    await page.getByRole("menuitem", { name: "向下拆分" }).click();
    await expect(pane3d).toBeVisible();
    await expect(page.locator('[data-multimodal-camera-pane="camera_front"]')).toBeVisible();
    await expect(page.locator('[data-multimodal-camera-pane="camera_side"]')).toBeVisible();

    await page.getByTestId("multimodal-tab-close-camera_side").click();
    await expect(page.getByTestId("multimodal-tab-camera_side")).toHaveCount(0);
    await page.getByTestId("multimodal-add-camera-trigger").click();
    await page.getByTestId("multimodal-add-camera-item-camera_side").click();
    await expect(page.getByTestId("multimodal-tab-camera_side")).toBeVisible();

    await page.setViewportSize({ width: 1120, height: 860 });
    await expect(container).toHaveAttribute("data-canvas-mode", "camera-2d");
    await expect(page.getByTestId("multimodal-split-toggle")).toBeDisabled();
  });

  test("2D 矢量绘制与重载持久化、2D↔3D 关联解绑及作用域撤销", async ({ page, seed, request }) => {
    test.setTimeout(90_000);
    const env = await prepareMultimodalLidar(request, seed);
    await seed.injectToken(page, env.adminEmail);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/projects/${env.projectId}/annotate?task=${env.taskIds[0]}`);
    await expect(page.getByTestId("pointcloud-stats")).toBeVisible({ timeout: 20_000 });

    await page.getByTestId("multimodal-add-camera-trigger").click();
    await page.getByTestId("multimodal-add-camera-item-camera_front").click();
    await waitForCamera2DReady(page, "camera_front");

    await page.getByTestId("tool-btn-box").click();
    const bboxAnn = await drawCamera2DBox(page, 0.22, 0.25, 0.16, 0.18, "car");
    expect(bboxAnn.sensor_role).toBe("camera_front");
    expect(bboxAnn.geometry.type).toBe("bbox");
    await expect(page.getByTestId("multimodal-tab-count-camera_front")).toHaveText("1");

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("camera-2d-selection-card")).toHaveCount(0);
    await page.getByTestId("tool-btn-polygon").click();
    const polyAnn = await drawCamera2DPolygon(
      page,
      [
        [0.56, 0.28],
        [0.68, 0.28],
        [0.66, 0.44],
        [0.54, 0.42],
      ],
      "pedestrian",
    );
    expect(polyAnn.sensor_role).toBe("camera_front");
    expect(polyAnn.geometry.type).toBe("polygon");
    await expect(page.getByTestId("multimodal-tab-count-camera_front")).toHaveText("2");

    await page.reload();
    await expect(page.getByTestId("pointcloud-stats")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("multimodal-tab-camera_front").click();
    await waitForCamera2DReady(page, "camera_front");
    await expect(page.getByTestId("multimodal-tab-count-camera_front")).toHaveText("2");

    const bboxRow = page.getByTestId(`box-list-item-${bboxAnn.id}`);
    await expect(bboxRow).toBeVisible({ timeout: 10_000 });
    await bboxRow.click();

    const selectionCard = page.getByTestId("camera-2d-selection-card");
    await expect(selectionCard).toBeVisible({ timeout: 10_000 });
    await expect(selectionCard.getByTestId("camera-2d-card-ownership")).toContainText(
      "独立 2D 单帧",
    );

    const linkRes = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`/annotations/${bboxAnn.id}/link-track`),
      { timeout: 10_000 },
    );
    await selectionCard.getByRole("button", { name: "关联到 3D 轨迹" }).click();
    expect((await linkRes).ok()).toBe(true);
    await expect(selectionCard.getByTestId("camera-2d-card-ownership")).toContainText("3D 联动");

    const unlinkRes = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`/annotations/${bboxAnn.id}/link-track`),
      { timeout: 10_000 },
    );
    await selectionCard.getByRole("button", { name: "解除 3D 关联" }).click();
    expect((await unlinkRes).ok()).toBe(true);
    await expect(selectionCard.getByTestId("camera-2d-card-ownership")).toContainText(
      "独立 2D 单帧",
    );

    const undoLinkRes = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`/annotations/${bboxAnn.id}/link-track`),
      { timeout: 10_000 },
    );
    await page.keyboard.press("Control+z");
    expect((await undoLinkRes).ok()).toBe(true);
    await expect(selectionCard.getByTestId("camera-2d-card-ownership")).toContainText("3D 联动");
  });

  test("切帧保留相机与分屏视角、2D 独立粘轨迹、跨帧相机作用域传播及 coco-multicamera 导出", async ({
    page,
    seed,
    request,
  }) => {
    test.setTimeout(90_000);
    const env = await prepareMultimodalLidar(request, seed);
    await seed.injectToken(page, env.adminEmail);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/projects/${env.projectId}/annotate?task=${env.taskIds[0]}`);
    await expect(page.getByTestId("pointcloud-stats")).toBeVisible({ timeout: 20_000 });

    await page.getByTestId("multimodal-add-camera-trigger").click();
    await page.getByTestId("multimodal-add-camera-item-camera_front").click();
    await waitForCamera2DReady(page, "camera_front");

    const scopeGroup = page.getByTestId("scene-tool-scope");
    await scopeGroup.getByRole("radio", { name: "轨迹范围" }).click();
    await page.getByTestId("tool-btn-box").click();

    const trackAnn = await drawCamera2DBox(page, 0.2, 0.25, 0.18, 0.2, "car");
    expect(trackAnn.sensor_role).toBe("camera_front");
    expect(trackAnn.track_id).toBeTruthy();

    const trackContextBar = page.getByTestId("camera-2d-track-context-bar");
    await expect(trackContextBar).toBeVisible();
    await expect(trackContextBar.getByTestId("camera-2d-track-context-badge")).toContainText(
      "2D 轨迹",
    );

    const container = page.getByTestId("multimodal-canvas-split-container");
    await page.getByRole("button", { name: "下一帧", exact: true }).click();
    await expect(trackContextBar.getByTestId("camera-2d-track-context-frame")).toContainText("F1/");
    await expect(container).toHaveAttribute("data-canvas-mode", "camera-2d");
    await expect(page.getByTestId("camera-2d-stage")).toHaveAttribute(
      "data-camera-role",
      "camera_front",
    );
    await expect(trackContextBar).toContainText("粘轨迹");
    await page.getByTestId("camera-2d-track-context-bar-actions-trigger").click();
    await expect(page.getByRole("menuitem", { name: /脱离轨迹/ })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByTestId("multimodal-split-toggle").click();
    await expect(container).toHaveAttribute("data-canvas-mode", "split");
    await page.getByRole("button", { name: "上一帧", exact: true }).click();
    await expect(container).toHaveAttribute("data-canvas-mode", "split");
    await expect(page.getByTestId("camera-2d-stage")).toHaveAttribute(
      "data-camera-role",
      "camera_front",
    );

    const capturedBodies: Array<Record<string, unknown>> = [];
    await page.route("**/api/v1/tasks/*/cross-frame-jobs", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      capturedBodies.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          id: "44444444-4444-4444-8444-444444444444",
          kind: "point_cloud_cross_frame",
          project_id: env.projectId,
          user_id: "user-1",
          project_display_id: "P-E2E",
          project_name: env.projectName,
          status: "completed",
          progress_pct: 100,
          payload: capturedBodies[capturedBodies.length - 1],
          result: {
            success_count: 1,
            skipped_count: 0,
            failed_count: 0,
            stale_count: 0,
          },
          error_message: null,
          celery_task_id: "celery-e2e-cam",
          started_at: "2026-12-13T00:00:00Z",
          completed_at: "2026-12-13T00:00:01Z",
          created_at: "2026-12-13T00:00:00Z",
          updated_at: "2026-12-13T00:00:01Z",
        }),
      });
    });

    await page.getByTestId("scene-cross-frame-job-center").click();
    const panel = page.locator('[data-workbench-panel="track-workbench"]');
    await expect(panel).toBeVisible();
    const scopeSelect = panel.getByTestId("cross-frame-sensor-scope-select");
    await expect(scopeSelect).toBeVisible();
    await scopeSelect.selectOption("camera");
    const roleSelect = panel.getByTestId("cross-frame-sensor-role-select");
    await expect(roleSelect).toHaveValue("camera_front");
    await panel.getByRole("button", { name: "启动任务" }).click();

    await expect.poll(() => capturedBodies.length).toBe(1);
    expect(capturedBodies[0]).toMatchObject({
      operation: "propagate",
      direction: "forward",
      sensor_scope: "camera",
      sensor_role: "camera_front",
    });

    await page.goto("/projects");
    const row = page.locator("tr", { hasText: env.projectName });
    await expect(row).toBeVisible({ timeout: 10_000 });
    await row.getByTitle("更多操作").click();
    await page.getByRole("menuitem", { name: "导出标注数据" }).click();

    const dialog = page.getByRole("dialog", { name: "导出标注数据" });
    await expect(dialog).toBeVisible();
    const preflightPromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/api/v1/projects/${env.projectId}/exports/lidar:preflight`,
      { timeout: 10_000 },
    );
    await dialog.getByRole("checkbox", { name: /^Multi-camera COCO/ }).click();
    const preflightRes = await preflightPromise;
    expect(preflightRes.status()).toBe(200);

    const capturedExportTargets: string[] = [];
    await page.route(`**/api/v1/projects/${env.projectId}/export*`, async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      capturedExportTargets.push(...new URL(route.request().url()).searchParams.getAll("targets"));
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          job_id: "00000000-0000-4000-8000-000000000002",
          status: "pending",
        }),
      });
    });

    const startExportBtn = dialog.getByRole("button", { name: "开始导出" });
    await expect(startExportBtn).toBeEnabled({ timeout: 10_000 });
    await startExportBtn.click();
    await expect.poll(() => capturedExportTargets).toContain("coco-multicamera");
  });
});
