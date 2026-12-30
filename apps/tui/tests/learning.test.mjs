import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "../src/client.ts";
import { parameters } from "../src/features/ai-access.ts";
import { readDesk, workspace } from "../src/features/collaboration.ts";
import { asyncRef, jobDetail } from "../src/features/jobs.ts";
import { modelsAndLearning } from "../src/features/learning.ts";
import {
  predictionJobs,
  predictionProjects,
  batchQueue,
} from "../src/features/prediction-history.ts";
import { trainingProjects, trainingQueue, warehouses } from "../src/features/training-hub.ts";

const user = "10000000-0000-4000-8000-000000000001",
  projectId = "20000000-0000-4000-8000-000000000002",
  id = "30000000-0000-4000-8000-000000000003",
  taskId = "40000000-0000-4000-8000-000000000004",
  batchId = "50000000-0000-4000-8000-000000000005";
const actor = { id: user, role: "project_admin", edition: "team" },
  root = { ...actor, role: "super_admin" };
const access = {
  project_id: projectId,
  user_id: user,
  is_manager: true,
  capabilities: ["project.read", "project.manage"],
};
const grant = { projectId, isManager: true, capabilities: access.capabilities };
const opaque = "+/甲=?&",
  end = { has_more: false, next_cursor: null, total: null };
const created = "2026-12-23T08:09:10.000Z";
const get = (path, expected) => {
  const url = new URL(path, "https://test.invalid");
  assert.equal(url.pathname, expected);
  return url.searchParams;
};
const fact = (row, label) => row.facts.find((x) => x.label === label)?.value;
const noRead = () => assert.fail("unauthorized request");
const find = (page, label) => page.items.find((x) => x.values.name === label);
const video = {
  id,
  task_id: taskId,
  project_id: projectId,
  project_name: "路面",
  model_key: "follow+1",
  status: "partially_reviewed",
  from_frame: 0,
  to_frame: 80,
  direction: "forward",
  created_at: created,
};
const asyncJob = {
  id,
  project_id: projectId,
  kind: "batch_predict",
  status: "failed",
  progress_pct: 50,
  created_at: created,
  payload: {
    batch_id: batchId,
    model_label: "车辆",
    model_key: "road-v2",
    prompt: "道路 Bearer private",
    token: "private",
    pipeline_stages: [{}, {}],
  },
  result: {
    total_cost: 0,
    duration_ms: 17.3,
    failed_count: 1,
    failed_prediction_ids: [taskId],
    pipeline_stages: [
      { stage: 2, ok: 4, failed: 0 },
      { stage: 6, targeted: 4, ok: 3, failed: 1, skipped_geometry: 0 },
    ],
  },
};

function client(read, identity = actor) {
  const c = new Client({}, () => {});
  c.actor = identity;
  c.panel = "browse";
  c.screen = { kind: "projects", items: [], row: 0 };
  c.session = { reader: () => read };
  return c;
}

test("AI workspace requires manager role, project grant and current user before reading project content", async () => {
  const menu = await readDesk(noRead, root, modelsAndLearning());
  for (const role of ["employee", "viewer"]) {
    const other = { ...actor, role };
    const c = client(noRead, other);
    await c.key("m");
    assert.equal(c.display.kind, "projects");
    assert.ok(!workspace(other, null).items.some((x) => x.label === "模型与学习"));
    await assert.rejects(readDesk(noRead, other, modelsAndLearning()), { status: 403 });
    for (const row of menu.items)
      await assert.rejects(readDesk(noRead, other, row.link), { status: 403 });
  }
  for (const grant of [
    { ...access, is_manager: false },
    { ...access, capabilities: ["project.read"] },
  ]) {
    await assert.rejects(
      readDesk(
        async (path) => {
          assert.equal(path, `/projects/${projectId}/access`);
          return grant;
        },
        actor,
        { kind: "learning", projectId },
      ),
      { status: 403 },
    );
  }
  const page = await readDesk(
    async (path) =>
      path.endsWith("/access") ? access : { id: projectId, name: "道路", display_id: "P-20" },
    { ...root, edition: "personal" },
    { kind: "learning", projectId },
  );
  await assert.rejects(
    readDesk(
      async (path) => {
        assert.ok(path.endsWith("/access"));
        return { ...access, is_manager: false };
      },
      actor,
      find(page, "训练数据").link,
      page,
    ),
    { status: 403 },
  );
  await assert.rejects(readDesk(noRead, actor, { kind: "run", id: "../outside", projectId }), /ID/);
});

test("从作业进入学习记录时按作业所属项目重新核对管理权限，拒绝后仍可查看作业", async () => {
  for (const [kind, field] of [
    ["sample_evaluation", "evaluation_id"],
    ["active_learning_round", "round_id"],
  ]) {
    const receipt = await jobDetail(
      async () => ({ ...asyncJob, kind, payload: { [field]: taskId, attempt_id: batchId } }),
      asyncRef(id),
    );
    await assert.rejects(
      readDesk(
        async (...args) => {
          assert.deepEqual(args, [`/projects/${projectId}/access`]);
          return { ...access, capabilities: ["project.read"] };
        },
        actor,
        receipt.target,
      ),
      { status: 403 },
    );
    assert.equal(fact(receipt, "执行尝试 ID"), batchId);
  }
});

test("project summary search matches model name and preserves zero eligibility and failure counts", async () => {
  const page = await predictionProjects("roAd").load(
    async (path) => {
      assert.equal(path, "/admin/preannotate-summary");
      return {
        items: [
          {
            project_id: projectId,
            project_name: "甲",
            ml_backend_name: "Road-1",
            active_batches: 0,
            ready_batches: 7,
            recent_failures: 0,
          },
          { project_id: user, project_name: "乙" },
        ],
      };
    },
    null,
    actor,
  );
  assert.equal(page.items.length, 1);
  assert.deepEqual(page.items[0].link, { kind: "preannotation", projectId });
  assert.equal(page.items[0].values.eligible, 0);
  assert.equal(page.items[0].values.ready, 7);
  assert.equal(fact(page.items[0], "未隐藏失败项"), "0");
  await assert.rejects(
    batchQueue(projectId).load(
      async () => ({ ...end, items: [{ batch_id: batchId, project_id: user }] }),
      null,
      actor,
      grant,
    ),
    /当前项目/,
  );
});

test("batch failure view joins exact job payload and failure ids, never guesses a batch from the project", async () => {
  const page = await readDesk(
    async (path, body) => {
      assert.equal(body, undefined);
      if (path.endsWith("/access")) return access;
      const q = get(path, "/async-jobs");
      assert.deepEqual(q.getAll("kind"), ["batch_predict"]);
      assert.equal(q.get("project_id"), projectId);
      return {
        items: [
          { ...asyncJob, id: user, payload: { batch_id: taskId } },
          { ...asyncJob, id: taskId, result: { failed_count: 1 } },
          asyncJob,
        ],
        total: 70,
        next_cursor: opaque,
        has_more: true,
      };
    },
    actor,
    { kind: "failures", projectId, batchId },
  );
  assert.equal(page.nextCursor, opaque);
  assert.equal(page.total, null);
  assert.deepEqual(
    page.items.map((x) => x.id),
    [id],
  );
  const row = page.items[0];
  assert.deepEqual(row.link, { kind: "receipt", ref: { kind: "prediction", projectId, id } });
  assert.equal(fact(row, "失败记录 ID"), taskId);
  assert.equal(fact(row, "成本（美元）"), "0.0000");
  assert.equal(fact(row, "耗时（ms）"), "17.3");
  assert.equal(fact(row, "模型键"), "road-v2");
  assert.match(fact(row, "提示词"), /道路.*已隐藏/);
  assert.match(fact(row, "阶段 6"), /目标 4.*失败 1.*跳过 0/);
  assert.equal(fact(row, "阶段 2"), "成功 4 · 失败 0");
  assert.doesNotMatch(JSON.stringify(row), /private/);
});

test("a page-local search with no match keeps the server cursor without exposing unrelated projects or totals", async () => {
  const read = async (path) => {
    if (path.endsWith("/access")) return access;
    const q = get(path, "/admin/failed-predictions");
    assert.equal(q.get("include_dismissed"), "false");
    if (!q.has("cursor"))
      return {
        items: [{ id, project_id: user, project_name: "不可见项目" }],
        total: 33,
        has_more: true,
        next_cursor: opaque,
      };
    assert.equal(q.get("cursor"), opaque);
    return {
      ...end,
      items: [
        {
          id,
          project_id: projectId,
          task_id: taskId,
          project_name: "路口",
          created_at: created,
          error_type: "stage_error",
          message: "阶段 6 https://host/private\nprivate",
          retry_count: 0,
        },
      ],
    };
  };
  const first = await readDesk(read, actor, { kind: "failures", projectId });
  assert.equal(first.items.length, 0);
  assert.equal(first.total, null);
  assert.equal(first.hasMore, true);
  const second = await readDesk(read, actor, first.route, undefined, {
    previous: first,
    direction: "next",
  });
  assert.deepEqual(second.items[0].link, { kind: "task", projectId, taskId });
  assert.equal(fact(second.items[0], "重试次数"), "0");
  assert.match(fact(second.items[0], "诊断摘要"), /阶段 6/);
  assert.doesNotMatch(JSON.stringify(second.items), /host|private/);
  const hidden = await second.choices[0].link.load(
    async (path) => {
      assert.equal(get(path, "/admin/failed-predictions").get("include_dismissed"), "true");
      return {
        ...end,
        items: [
          { id, project_id: projectId, task_id: null, retry_count: 0, dismissed_at: created },
        ],
      };
    },
    null,
    actor,
    grant,
  );
  assert.equal(hidden.items[0].values.status, "已隐藏");
  assert.deepEqual(hidden.items[0].link, { kind: "preannotation", projectId });
});

test("video status counts keep their model scope, not the active state or async job filters", async () => {
  const result = await predictionJobs("video", projectId, "partially_reviewed", "follow+1").load(
    async (path) => {
      const q = get(path, "/video-tracker-jobs");
      assert.equal(q.get("model_key"), video.model_key);
      assert.equal(q.get("status"), video.status);
      assert.equal(q.get("cursor"), opaque);
      assert.equal(q.get("project_id"), projectId);
      assert.ok(!q.has("kind"));
      return { items: [video], counts: { accepted: 9, partially_reviewed: 1 }, next_cursor: null };
    },
    opaque,
    actor,
    grant,
  );
  assert.ok(result.choices.some((c) => c.label === "已采纳 · 9"));
  assert.equal(result.items[0].values.range, "0–80");
  const imported = await predictionJobs("prediction", projectId, "failed", "a+b", true).load(
    async (path) => {
      const q = get(path, "/async-jobs");
      assert.deepEqual(q.getAll("kind"), ["predictions_import"]);
      assert.equal(q.get("search"), "a+b");
      assert.equal(q.get("status"), "failed");
      return { ...end, items: [{ ...asyncJob, kind: "predictions_import" }] };
    },
    null,
    actor,
    grant,
  );
  assert.equal(imported.items[0].values.name, "预测导入");
});

test("opening and leaving a video receipt restores the exact row, ignores a late response and never cancels tracking", async () => {
  let late;
  const paths = [];
  const c = client(async (path, body) => {
    assert.equal(body, undefined);
    paths.push(path);
    if (path.startsWith("/video-tracker-jobs?"))
      return {
        items: [{ ...video, id: taskId }, video],
        counts: { partially_reviewed: 2 },
        next_cursor: null,
      };
    assert.equal(path, `/video-tracker-jobs/${id}`);
    if (late === null)
      return new Promise((resolve) => {
        late = resolve;
      });
    return { ...video, job_kind: "correction", revision: 0, correction_frame: 0 };
  });
  await c.key("m");
  const index = c.display.items.findIndex((x) => x.link?.kind === "videoJobs");
  assert.ok(index >= 0);
  for (let i = 0; i < index; i++) await c.key("down");
  await c.key("enter");
  await c.key("down");
  await c.key("enter");
  assert.equal(c.display.detail.ref.kind, "video");
  assert.equal(c.display.detail.active, false);
  assert.equal(fact(c.display.detail, "纠正帧"), "0");
  await c.key("escape");
  assert.equal(c.display.row, 1);
  late = null;
  const pending = c.key("enter");
  await c.key("escape");
  await c.key("escape");
  late(video);
  await pending;
  assert.equal(c.display.title, "模型与学习");
  assert.equal(c.display.row, index);
  assert.equal(paths.length, 3);
});

test("training project paging preserves server search and does not conflate active runs with preparation", async () => {
  const result = await trainingProjects()
    .search.apply("  A+B & 名称  ")
    .load(
      async (path) => {
        const q = get(path, "/training/projects");
        assert.equal(q.get("search"), "A+B & 名称");
        assert.equal(q.get("cursor"), opaque);
        assert.equal(q.get("include_total"), "false");
        return {
          ...end,
          items: [
            {
              id: projectId,
              name: "A+B & 名称",
              data_type: "video",
              can_prepare_dataset: false,
              preparation_reason: "仅图片",
              ready_dataset_count: 0,
              active_run_count: 1,
            },
          ],
        };
      },
      opaque,
      actor,
    );
  assert.deepEqual(result.items[0].link, { kind: "learning", projectId });
  assert.equal(result.items[0].values.reason, "仅图片");
  assert.equal(result.items[0].values.ready, 0);
  assert.equal(result.items[0].values.active, 1);
});

test("failed queue can include a lost executor; framework totals stay distinct from filtered page totals", async () => {
  const page = await trainingQueue("failed").load(
    async () => ({
      ...end,
      items: [],
      counts: { active: 0, queued: 0, running: 0, failed: 0, succeeded: 0, cancelled: 0 },
    }),
    null,
    root,
  );
  assert.ok(!page.choices.some((x) => x.label === "Ultralytics"));
  const choices = page.choices.find((x) => x.label === "从训练仓库选择框架").link;
  const empty = await choices.load(
    async (path) => {
      assert.equal(path, "/training/catalog");
      return { items: [] };
    },
    null,
    root,
  );
  assert.equal(empty.total, 0);
  const registered = await choices.load(
    async () => ({
      items: [
        { framework: "libreyolo", version: "1" },
        { framework: "district_v2", version: "2" },
      ],
    }),
    null,
    root,
  );
  assert.equal(registered.items[1].values.name, "district_v2");
  const filtered = find(registered, "LibreYOLO").link;
  const runs = await filtered.load(
    async (path) => {
      const q = get(path, "/training/runs");
      assert.equal(q.get("state"), "failed");
      assert.equal(q.get("framework"), "libreyolo");
      assert.equal(q.get("cursor"), opaque);
      return {
        ...end,
        total: 2,
        items: [
          {
            project_name: "道路",
            run: {
              id,
              project_id: projectId,
              status: "lost",
              name: "实验",
              config: { framework: "libreyolo", password: "private" },
              error_message: "超时 token=private",
            },
          },
        ],
        counts: { active: 5, queued: 4, running: 1, succeeded: 7, failed: 1, cancelled: 3 },
      };
    },
    opaque,
    actor,
  );
  assert.match(runs.counts, /失败 1/);
  assert.equal(runs.total, 2);
  assert.equal(runs.items[0].values.status, "执行器失联");
  assert.deepEqual(runs.items[0].link, { kind: "run", id, projectId });
  assert.doesNotMatch(JSON.stringify(runs), /private/);
});

test("project framework discovery retains scope, history and permission checks", async () => {
  const hub = await readDesk(
    async (path) => (path.endsWith("/access") ? access : { id: projectId, name: "道路" }),
    actor,
    { kind: "learning", projectId },
  );
  for (const label of ["实验与尝试", "候选模型", "实验比较"]) {
    const route = find(hub, label).link;
    const empty = await route.load(async () => ({ ...end, items: [] }), null, actor, grant);
    assert.ok(!empty.choices.some((x) => x.label === "Ultralytics" || x.label === "LibreYOLO"));
    const catalog = empty.choices.find((x) => x.label === "从训练仓库选择框架").link;
    await assert.rejects(catalog.load(noRead, null, actor, { ...grant, isManager: false }), {
      status: 403,
    });
    const options = await catalog.load(
      async (path) => {
        assert.equal(path, `/projects/${projectId}/training-runs/catalog`);
        return { items: [{ framework: "new-trainer", version: "2" }] };
      },
      null,
      actor,
      grant,
    );
    const target = options.items[0].link;
    await target.load(
      async (path) => {
        const q = get(
          path,
          `/projects/${projectId}/${label === "候选模型" ? "trained-models" : "training-runs"}`,
        );
        assert.equal(q.get("framework"), "new-trainer");
        return { ...end, items: [] };
      },
      null,
      actor,
      grant,
    );
  }
});

test("inactive executor, warehouse and exact model capabilities are independent, with no object keys", async () => {
  const catalog = {
    enabled: false,
    busy: false,
    online: false,
    items: [
      {
        framework: "demo",
        version: "A",
        capabilities: { tasks: ["detect"], model_registration: true },
        base_models: [
          {
            id: "seg",
            task: "segment",
            object_key: "private",
            capabilities: { model_registration: false },
          },
        ],
      },
    ],
    resource_slots: [
      { resource_id: "gpu0", online: false, busy: false, device_kind: "gpu", unified_memory_mb: 0 },
    ],
  };
  const read = async (path) => {
    assert.equal(path, "/training/catalog");
    return catalog;
  };
  const hub = await warehouses().load(read, null, actor);
  assert.equal(hub.items[0].values.status, "未启用");
  assert.equal(fact(hub.items[1], "统一内存 (MB)"), "0");
  const open = hub.items[2].link;
  const models = await open.load(read, null, actor);
  assert.equal(fact(models.items[0], "支持注册"), "否");
  assert.doesNotMatch(JSON.stringify(models), /private/);
  await assert.rejects(
    open.load(async () => ({ ...catalog, items: [] }), null, actor),
    /仓库已变化/,
  );
});

test("configuration projection keeps exact nested values but not secret fields, encoded payloads or controls", () => {
  const rows = parameters("超参数", {
    augment: {
      ratio: 0,
      flip: false,
      steps: [0.000001, 3],
      api_key: "private",
      headers: { key: "private" },
    },
    nested: '{"access": "private"}',
    source: "s3://host/private",
    label: "\x1b[31m中文",
  });
  assert.deepEqual(
    rows.slice(0, 4).map((x) => [x.label, x.value]),
    [
      ["augment.ratio", "0"],
      ["augment.flip", "否"],
      ["augment.steps[0]", "0.000001"],
      ["augment.steps[1]", "3"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(rows), /private|host|31m/);
});
