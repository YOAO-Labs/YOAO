import { expect, test, SeedAPI, type ProjectRolesSeedData } from "../fixtures/seed";
import type { APIRequestContext, Page } from "@playwright/test";

const API_BASE = process.env.PLAYWRIGHT_API_BASE ?? "http://127.0.0.1:8010";

const auth = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Connection: "close",
});

const BBOX = { type: "bbox", x: 0.2, y: 0.2, w: 0.3, h: 0.3 } as const;

const annotationPayload = {
  annotation_type: "bbox",
  tool_unit_id: "bbox",
  class_name: "car",
  geometry: BBOX,
};

async function submitPeerAnnotation(
  request: APIRequestContext,
  seed: SeedAPI,
  data: ProjectRolesSeedData,
): Promise<void> {
  const token = await seed.accessToken(data.peer_email);
  const created = await request.post(
    `${API_BASE}/api/v1/tasks/${data.review_task_id}/annotations`,
    { headers: auth(token), data: annotationPayload },
  );
  expect(created.status(), await created.text()).toBe(201);
  const submitted = await request.post(`${API_BASE}/api/v1/tasks/${data.review_task_id}/submit`, {
    headers: auth(token),
  });
  expect(submitted.status(), await submitted.text()).toBe(200);
}

async function drawAndSaveBbox(page: Page): Promise<void> {
  const stage = page.getByTestId("workbench-stage");
  await expect(stage).toHaveAttribute("data-image-ready", "true", { timeout: 20_000 });
  const bboxBtn = page.getByTestId("tool-btn-box");
  await bboxBtn.click();
  await expect(bboxBtn).toHaveAttribute("aria-pressed", "true");

  const points = await stage.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const width = Number(node.getAttribute("data-media-width"));
    const height = Number(node.getAttribute("data-media-height"));
    const x = rect.x + Number(node.getAttribute("data-media-x"));
    const y = rect.y + Number(node.getAttribute("data-media-y"));
    return {
      start: { x: Math.round(x + width * 0.25), y: Math.round(y + height * 0.25) },
      end: { x: Math.round(x + width * 0.55), y: Math.round(y + height * 0.55) },
    };
  });
  for (const point of [points.start, points.end]) {
    expect(
      await stage.evaluate((node, at) => {
        const target = document.elementFromPoint(at.x, at.y);
        return target instanceof HTMLCanvasElement && node.contains(target);
      }, point),
      "绘制坐标必须命中画布",
    ).toBe(true);
  }

  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await expect(stage).toHaveAttribute("data-drag-kind", "draw");
  await page.mouse.move(points.end.x, points.end.y, { steps: 8 });
  await page.mouse.up();

  const picker = page.getByTestId("class-picker-popover");
  await expect(picker).toBeVisible();
  await picker.locator("span").filter({ hasText: /^car$/ }).click();
}

async function readOfflineQueue(
  page: Page,
): Promise<Array<{ taskId?: string; projectId?: string; userId?: string }>> {
  return page.evaluate(
    () =>
      new Promise<Array<{ taskId?: string; projectId?: string; userId?: string }>>(
        (resolve, reject) => {
          const open = indexedDB.open("keyval-store");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains("keyval")) {
              resolve([]);
              return;
            }
            const tx = db.transaction("keyval", "readonly");
            const get = tx.objectStore("keyval").get("anno.offline-queue.v1");
            get.onerror = () => reject(get.error);
            get.onsuccess = () => {
              const value = get.result;
              resolve(Array.isArray(value) ? value : []);
            };
          };
        },
      ),
  );
}

test.describe("project-scoped employee roles", () => {
  test("窄屏保留队列筛选和选择，工作台从 768 像素起打开", async ({ page, request, seed }) => {
    test.setTimeout(60_000);
    const data = await seed.projectRoles();
    await submitPeerAnnotation(request, seed, data);
    await seed.injectToken(page, data.employee_email);
    await page.setViewportSize({ width: 767, height: 900 });

    const { a, b } = data.projects;
    const editorRequests: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (
        /^\/api\/v1\/tasks\/[^/]+(?:\/lock|\/review\/claim)?$/.test(path) ||
        /^\/api\/v1\/files\/tasks\/[^/]+\/original/.test(path)
      ) {
        editorRequests.push(path);
      }
    });
    for (const [mode, project, task, queue] of [
      ["annotate", a, data.annotation_task_id, `/annotate?batch=${a.batch_id}&status=rejected`],
      [
        "review",
        b,
        data.review_task_id,
        `/review?project=${b.project_id}&batch=${b.batch_id}&assignee=${data.users.peer.id}`,
      ],
    ] as const) {
      const search = new URLSearchParams({ batch: project.batch_id, task, returnTo: queue });
      await page.goto(`/projects/${project.project_id}/${mode}?${search}`);
      const main = page.getByRole("main");
      await expect(main.getByRole("heading", { level: 1, name: /桌面端/ })).toBeVisible();
      await expect(page.getByTestId("workbench-stage")).toHaveCount(0);
      const back = main.getByRole("link", { name: /返回/ });
      await expect(back).toHaveAttribute("href", queue);
      await back.click();
      await expect(page).toHaveURL(new URL(queue, page.url()).href);
      await expect(page.getByText(/画布需要桌面端/)).toBeVisible();
      if (mode === "annotate") {
        await expect(page.getByRole("radio", { name: "待重做" })).toBeChecked();
        await page.getByRole("radio", { name: "全部", exact: true }).click();
        await expect(page.getByText(/\d+ 个标注 · \d+ 个预测/).first()).toBeVisible();
        await expect(page.getByRole("button", { name: /^打开 / }).first()).toBeDisabled();
        await expect(page.getByRole("button", { name: "打开画布" })).toHaveCount(0);
        const batchFilters = page.getByRole("complementary", { name: "项目与批次" });
        await batchFilters.locator("summary").click();
        await batchFilters.getByRole("button", { name: "全部批次" }).click();
        await expect(page.getByRole("heading", { name: "批次列表" })).toBeVisible();
      } else {
        const taskCheckbox = page.getByRole("checkbox", { name: /^选择任务 / }).first();
        await taskCheckbox.check();
        await expect(page.getByRole("button", { name: "批量通过 (1)" })).toBeEnabled();
        await expect(page.getByRole("button", { name: /^打开 / }).first()).toBeDisabled();
        await expect(page.getByRole("button", { name: "打开画布" })).toHaveCount(0);
        await page.setViewportSize({ width: 768, height: 900 });
        await expect(page.getByRole("button", { name: "打开画布" })).toBeEnabled();
        await expect(taskCheckbox).toBeChecked();
      }
    }
    expect(editorRequests).toEqual([]);

    await page.setViewportSize({ width: 767, height: 900 });
    await page.goto(`/projects/${a.project_id}/annotate?task=${data.annotation_task_id}`);
    await expect(page.getByRole("link", { name: "返回标注队列" })).toHaveAttribute(
      "href",
      "/annotate",
    );
    await page.setViewportSize({ width: 768, height: 900 });
    await expect(page.getByTestId("workbench-stage")).toHaveAttribute("data-image-ready", "true", {
      timeout: 20_000,
    });
    expect(editorRequests).toContain(`/api/v1/tasks/${data.annotation_task_id}`);
  });

  test("same employee annotates A and reviews B in two tabs of one account", async ({
    page,
    context,
    request,
    seed,
  }) => {
    test.setTimeout(120_000);
    const data = await seed.projectRoles();
    await submitPeerAnnotation(request, seed, data);

    await seed.injectToken(page, data.employee_email);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto(
      `/projects/${data.projects.a.project_id}/annotate?task=${data.annotation_task_id}`,
    );
    await expect(page.getByTestId("workbench-stage")).toHaveAttribute("data-image-ready", "true", {
      timeout: 20_000,
    });
    await expect(page.getByTestId("tool-btn-box")).toBeVisible();
    await expect(page.getByTestId("workbench-submit")).toBeVisible();
    await expect(page.getByTestId("review-approve")).toHaveCount(0);

    const reviewTab = await context.newPage();
    await reviewTab.setViewportSize({ width: 1440, height: 900 });
    const claimResponse = reviewTab.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/v1/tasks/${data.review_task_id}/review/claim` &&
        response.request().method() === "POST",
    );
    await reviewTab.goto(
      `/projects/${data.projects.b.project_id}/review?task=${data.review_task_id}`,
    );
    const claim = await claimResponse;
    expect(claim.status(), await claim.text()).toBe(200);
    expect((await claim.json()).is_self).toBe(true);
    await expect(reviewTab.getByTestId("review-approve")).toBeVisible({ timeout: 15_000 });
    await expect(reviewTab.getByTestId("review-reject")).toBeVisible();
    await expect(reviewTab.getByTestId("workbench-submit")).toHaveCount(0);

    await page.bringToFront();
    await expect(page.getByTestId("workbench-submit")).toBeVisible();
    await expect(page.getByTestId("review-approve")).toHaveCount(0);

    await drawAndSaveBbox(page);
    await expect(page.getByTestId("workbench-stage")).toHaveAttribute("data-user-box-count", "1");
    const [submitted] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/api/v1/tasks/${data.annotation_task_id}/submit` &&
          response.request().method() === "POST",
      ),
      page.getByTestId("workbench-submit").click(),
    ]);
    expect(submitted.status(), await submitted.text()).toBe(200);

    await reviewTab.bringToFront();
    const [approved] = await Promise.all([
      reviewTab.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
            `/api/v1/tasks/${data.review_task_id}/review/approve` &&
          response.request().method() === "POST",
      ),
      reviewTab.getByTestId("review-approve").click(),
    ]);
    expect(approved.status(), await approved.text()).toBe(200);

    const aOwnerTask = await request.get(`${API_BASE}/api/v1/tasks/${data.annotation_task_id}`, {
      headers: auth(await seed.accessToken(data.owner_email_a)),
    });
    expect(aOwnerTask.status(), await aOwnerTask.text()).toBe(200);
    expect((await aOwnerTask.json()).status).toBe("review");
    const bOwnerTask = await request.get(`${API_BASE}/api/v1/tasks/${data.review_task_id}`, {
      headers: auth(await seed.accessToken(data.owner_email_b)),
    });
    expect(bOwnerTask.status(), await bOwnerTask.text()).toBe(200);
    expect((await bOwnerTask.json()).status).toBe("completed");

    await reviewTab.close();
  });

  test("opposite project actions are denied and project C stays invisible", async ({
    page,
    request,
    seed,
  }) => {
    test.setTimeout(90_000);
    const data = await seed.projectRoles();
    await submitPeerAnnotation(request, seed, data);
    const token = await seed.accessToken(data.employee_email);
    const headers = auth(token);

    const claimA = await request.post(
      `${API_BASE}/api/v1/tasks/${data.annotation_task_id}/review/claim`,
      { headers },
    );
    expect(claimA.status(), await claimA.text()).toBe(403);

    const submitB = await request.post(`${API_BASE}/api/v1/tasks/${data.review_task_id}/submit`, {
      headers,
    });
    expect(submitB.status(), await submitB.text()).toBe(403);

    const cAccess = await request.get(
      `${API_BASE}/api/v1/projects/${data.projects.c.project_id}/access`,
      { headers },
    );
    expect([403, 404]).toContain(cAccess.status());
    const annotateC = await request.post(
      `${API_BASE}/api/v1/tasks/${data.c_assigned_task_id}/annotations`,
      { headers, data: annotationPayload },
    );
    expect([403, 404]).toContain(annotateC.status());

    await seed.injectToken(page, data.employee_email);
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const url of [
      `/projects/${data.projects.c.project_id}/annotate?task=${data.c_assigned_task_id}`,
      `/projects/${data.projects.a.project_id}/review?task=${data.annotation_task_id}`,
      `/projects/${data.projects.b.project_id}/annotate?task=${data.review_task_id}`,
    ]) {
      await page.goto(url);
      await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });
    }
  });

  test("owner previews and applies a member role change with CAS, viewers stay read-only", async ({
    page,
    request,
    seed,
  }) => {
    test.setTimeout(90_000);
    const data = await seed.projectRoles();
    const ownerToken = await seed.accessToken(data.owner_email_a);
    const ownerHeaders = auth(ownerToken);

    const viewerAsAnnotator = await request.post(
      `${API_BASE}/api/v1/projects/${data.projects.a.project_id}/members`,
      {
        headers: ownerHeaders,
        data: { user_id: data.users.viewer_unassigned.id, role: "annotator" },
      },
    );
    expect([400, 409]).toContain(viewerAsAnnotator.status());
    const viewerAsViewer = await request.post(
      `${API_BASE}/api/v1/projects/${data.projects.a.project_id}/members`,
      {
        headers: ownerHeaders,
        data: { user_id: data.users.viewer_unassigned.id, role: "viewer" },
      },
    );
    expect(viewerAsViewer.status(), await viewerAsViewer.text()).toBe(201);

    await seed.injectToken(page, data.owner_email_a);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/projects/${data.projects.a.project_id}/settings`);
    await page.getByTestId("settings-tab-members").click();

    const viewerRow = page.getByRole("row").filter({ hasText: data.viewer_email });
    await expect(viewerRow.getByText("观察者").first()).toBeVisible({ timeout: 15_000 });

    const spareRow = page.getByRole("row").filter({ hasText: data.spare_email });
    await spareRow.getByRole("button", { name: "更改职责" }).click();
    const dialog = page.getByRole("dialog").filter({ hasText: "更改职责" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("目标项目职责")).toHaveValue("viewer");
    await dialog.getByLabel("目标项目职责").selectOption("annotator");
    await expect(dialog.getByText(/当前职责.*目标职责/)).toBeVisible({ timeout: 15_000 });
    await dialog.getByLabel("变更原因").fill("B6 验收：调整项目职责");
    const saveRole = dialog.getByRole("button", { name: "保存职责" });
    await expect(saveRole).toBeEnabled({ timeout: 15_000 });
    await saveRole.click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(
      page.getByRole("row").filter({ hasText: data.spare_email }).getByText("标注员"),
    ).toBeVisible();

    const membersResponse = await request.get(
      `${API_BASE}/api/v1/projects/${data.projects.a.project_id}/members`,
      { headers: ownerHeaders },
    );
    expect(membersResponse.ok(), await membersResponse.text()).toBe(true);
    const spareMember = (
      (await membersResponse.json()) as Array<{ id: string; user_email: string; version: number }>
    ).find((member) => member.user_email === data.spare_email);
    if (!spareMember) throw new Error("spare membership missing");

    const previewResponse = await request.post(
      `${API_BASE}/api/v1/projects/${data.projects.a.project_id}/members/${spareMember.id}/role/preview`,
      { headers: ownerHeaders, data: { project_role: "reviewer" } },
    );
    expect(previewResponse.ok(), await previewResponse.text()).toBe(true);
    const preview = (await previewResponse.json()) as {
      current_version: number;
      preview_token: string;
    };
    const changePayload = {
      project_role: "reviewer",
      expected_version: preview.current_version,
      preview_token: preview.preview_token,
      reason: "B6 验收：职责切换",
    };
    const applied = await request.patch(
      `${API_BASE}/api/v1/projects/${data.projects.a.project_id}/members/${spareMember.id}/role`,
      { headers: ownerHeaders, data: changePayload },
    );
    expect(applied.ok(), await applied.text()).toBe(true);
    const replay = await request.patch(
      `${API_BASE}/api/v1/projects/${data.projects.a.project_id}/members/${spareMember.id}/role`,
      { headers: ownerHeaders, data: changePayload },
    );
    expect(replay.status(), await replay.text()).toBe(409);
  });

  test("revoking the current project denies the queued draft while the authorized project works", async ({
    page,
    context,
    request,
    seed,
  }) => {
    test.setTimeout(120_000);
    const data = await seed.projectRoles();
    await submitPeerAnnotation(request, seed, data);

    await seed.injectToken(page, data.employee_email);
    await page.setViewportSize({ width: 1440, height: 900 });
    const dAccessPath = `/api/v1/projects/${data.projects.d.project_id}/access`;

    await page.goto(
      `/projects/${data.projects.d.project_id}/annotate?task=${data.open_pool_task_id}`,
    );
    await expect(page.getByTestId("workbench-stage")).toHaveAttribute("data-image-ready", "true", {
      timeout: 20_000,
    });
    await context.setOffline(true);
    await drawAndSaveBbox(page);
    await expect
      .poll(async () => (await readOfflineQueue(page)).length, { timeout: 15_000 })
      .toBeGreaterThan(0);

    const token = await seed.accessToken(data.employee_email);
    const released = await request.delete(
      `${API_BASE}/api/v1/tasks/${data.open_pool_task_id}/lock`,
      { headers: auth(token) },
    );
    expect(released.status(), await released.text()).toBe(204);
    const ownerToken = await seed.accessToken(data.owner_email_a);
    const ownerHeaders = auth(ownerToken);
    const membersResponse = await request.get(
      `${API_BASE}/api/v1/projects/${data.projects.d.project_id}/members`,
      { headers: ownerHeaders },
    );
    const employeeMember = (
      (await membersResponse.json()) as Array<{ id: string; user_email: string }>
    ).find((member) => member.user_email === data.employee_email);
    if (!employeeMember) throw new Error("employee membership missing");
    const removed = await request.delete(
      `${API_BASE}/api/v1/projects/${data.projects.d.project_id}/members/${employeeMember.id}`,
      { headers: ownerHeaders },
    );
    expect(removed.status(), await removed.text()).toBe(204);
    const revokedAccess = await request.get(dAccessPath, { headers: auth(token) });
    expect([403, 404]).toContain(revokedAccess.status());

    const drainAccessCheck = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === dAccessPath && response.request().method() === "GET",
      { timeout: 20_000 },
    );
    await context.setOffline(false);
    const drainAccess = await drainAccessCheck;
    expect([403, 404]).toContain(drainAccess.status());
    await expect
      .poll(
        async () =>
          (await readOfflineQueue(page)).some((op) => op.taskId === data.open_pool_task_id),
        { timeout: 15_000 },
      )
      .toBe(true);

    const dAnnotations = await request.get(
      `${API_BASE}/api/v1/tasks/${data.open_pool_task_id}/annotations`,
      { headers: ownerHeaders },
    );
    expect(dAnnotations.status(), await dAnnotations.text()).toBe(200);
    expect(await dAnnotations.json()).toEqual([]);

    await page.goto(`/projects/${data.projects.b.project_id}/review?task=${data.review_task_id}`);
    await expect(page.getByTestId("review-approve")).toBeVisible({ timeout: 20_000 });
    const [approved] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
            `/api/v1/tasks/${data.review_task_id}/review/approve` &&
          response.request().method() === "POST",
      ),
      page.getByTestId("review-approve").click(),
    ]);
    expect(approved.status(), await approved.text()).toBe(200);
  });

  test("employee dashboard separates annotator and reviewer projects", async ({
    page,
    request,
    seed,
  }) => {
    test.setTimeout(90_000);
    const data = await seed.projectRoles();
    await submitPeerAnnotation(request, seed, data);

    const projectName = async (key: "a" | "b" | "c" | "d") => {
      const response = await request.get(
        `${API_BASE}/api/v1/projects/${data.projects[key].project_id}`,
        { headers: auth(await seed.accessToken(data.projects[key].owner_email)) },
      );
      expect(response.ok(), await response.text()).toBe(true);
      return ((await response.json()) as { name: string }).name;
    };
    const names = {
      a: await projectName("a"),
      b: await projectName("b"),
      c: await projectName("c"),
      d: await projectName("d"),
    };

    await seed.injectToken(page, data.employee_email);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/dashboard");
    await expect(
      page.locator('a[data-sidebar="menu-sub-button"][href="/dashboard?mode=annotate"]'),
    ).toBeVisible({
      timeout: 20_000,
    });

    const main = page.getByRole("main");
    await expect(main.getByText(names.a, { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(main.getByText(names.d, { exact: true }).first()).toBeVisible();
    await expect(main.getByText(names.b, { exact: true })).toHaveCount(0);
    await expect(main.getByText(names.c, { exact: true })).toHaveCount(0);

    await page.locator('a[data-sidebar="menu-sub-button"][href="/dashboard?mode=review"]').click();
    await expect(page).toHaveURL(/\/dashboard\?mode=review/);
    await expect(main.getByText(names.b, { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(main.getByText(names.a, { exact: true })).toHaveCount(0);
    await expect(main.getByText(names.d, { exact: true })).toHaveCount(0);
    await expect(main.getByText(names.c, { exact: true })).toHaveCount(0);
  });

  test("viewer project entry reaches the read-only data manager", async ({ page, seed }) => {
    test.setTimeout(90_000);
    const data = await seed.projectRoles();

    await seed.injectToken(page, data.viewer_email);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/dashboard");

    const projectCard = page
      .getByTestId("viewer-project-card")
      .filter({ hasText: "E2E Project Roles A" });
    await expect(projectCard).toBeVisible({ timeout: 20_000 });
    await projectCard.getByRole("button", { name: "打开", exact: true }).click();
    await expect(page).toHaveURL(
      new RegExp(`/projects/${data.projects.a.project_id}/data-manager`),
      { timeout: 15_000 },
    );
    await expect(page.getByRole("tablist", { name: "Data Manager 数据粒度" })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("workbench-stage")).toHaveCount(0);
    await expect(page.getByTestId("data-manager-task-actions")).toHaveCount(0);
  });

  test("employee without projects sees the empty state", async ({ page, seed }) => {
    test.setTimeout(60_000);
    const data = await seed.projectRoles();

    await seed.injectToken(page, data.solo_email);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/dashboard");
    await expect(page.getByText("等待分配项目")).toBeVisible({ timeout: 20_000 });
  });
});
