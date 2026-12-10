import { test, expect } from "../fixtures/seed";
import { json } from "../helpers/api-response";

const api = `${process.env.PLAYWRIGHT_API_BASE ?? "http://127.0.0.1:8010"}/api/v1`;

test("批量退回只处理筛选结果，并在标注队列中显示待重做任务", async ({
  seed,
  request,
  page,
  browser,
}) => {
  const data = await seed.owned();
  const [first, second, other] = data.task_ids;
  const headers = { Authorization: `Bearer ${await seed.accessToken(data.annotator_email)}` };
  for (const id of [first, second, other]) {
    await seed.createTaskAnnotation(id, data.annotator_email, {
      annotation_type: "bbox",
      tool_unit_id: "bbox",
      class_name: id === other ? "person" : "car",
      geometry: { type: "bbox", x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    });
    await json(await request.post(`${api}/tasks/${id}/submit`, { headers }), 200);
  }
  const { batch_id } = await json<{ batch_id: string }>(
    await request.get(`${api}/tasks/${first}`, { headers }),
    200,
  );
  await seed.injectToken(page, data.reviewer_email);
  const annotationReads: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "GET" && /\/tasks\/[^/]+\/annotations$/.test(new URL(req.url()).pathname))
      annotationReads.push(req.url());
  });
  await page.goto(`/review?project=${data.project_id}&batch=${batch_id}`);
  await page.getByRole("searchbox", { name: "精确搜索标注类别" }).fill("car");
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  await page.getByRole("checkbox", { name: "选择已加载任务，共 2 个待审核任务" }).check();
  await page.getByRole("button", { name: "批量退回 (2)" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await dialog.press("3");
  await dialog.getByRole("textbox").fill("请检查车辆类别");
  await dialog.getByRole("textbox").press("Control+Enter");
  await expect(page.getByText("已退回 2/2 个任务", { exact: true })).toBeVisible();
  expect(annotationReads).toEqual([]);
  expect(await json(await request.get(`${api}/tasks/${other}`, { headers }), 200)).toMatchObject({
    status: "review",
  });
  await page.goto("/dashboard?mode=review");
  await page.getByRole("button", { name: "通过", exact: true }).click();
  await expect(page.getByText("任务已通过审核", { exact: true })).toBeVisible();
  expect(await json(await request.get(`${api}/tasks/${other}`, { headers }), 200)).toMatchObject({
    status: "completed",
  });

  const annotator = await browser.newPage({ baseURL: new URL(page.url()).origin });
  try {
    await seed.injectToken(annotator, data.annotator_email);
    await annotator.goto("/dashboard?mode=annotate");
    await expect(
      annotator.getByRole("link", { name: "查看E2E Default Batch的任务" }),
    ).toBeVisible();
    await annotator.goto("/annotate?status=rejected");
    const card = annotator.getByRole("button", { name: /^查看批次 .* E2E Default Batch$/ });
    await expect(card).toContainText(/待重做\s*2/);
    await card.click();
    await expect(annotator.getByText("共 2 个任务", { exact: true })).toBeVisible();
  } finally {
    await annotator.close();
  }
});
