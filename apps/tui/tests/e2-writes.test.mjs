import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { Client } from "../src/client.ts";
import {
  batchLockReview,
  validateDueDate,
  validateLockReason,
  validateProjectName,
} from "../src/features/project-writes.ts";
import {
  datasetActions,
  sourceActions,
  validateDatasetName,
} from "../src/features/dataset-writes.ts";
import { trainingRunActions, trainingRunReview } from "../src/features/ai-writes.ts";
import { Profiles } from "../src/runtime/profiles.ts";

const projectId = "10000000-0000-4000-8000-000000000001";
const batchId = "10000000-0000-4000-8000-000000000002";
const datasetId = "10000000-0000-4000-8000-000000000003";
const sourceId = "10000000-0000-4000-8000-000000000004";
const locationId = "10000000-0000-4000-8000-000000000005";
const scanRunId = "10000000-0000-4000-8000-000000000006";
const failedId = "10000000-0000-4000-8000-000000000007";
const taskId = "10000000-0000-4000-8000-000000000008";
const runId = "10000000-0000-4000-8000-000000000009";
const attemptId = "10000000-0000-4000-8000-000000000010";
const policyId = "10000000-0000-4000-8000-000000000011";
const frozenId = "10000000-0000-4000-8000-000000000012";
const actor = {
  id: "20000000-0000-4000-8000-000000000001",
  name: "超管甲",
  role: "super_admin",
  edition: "team",
};

function makeProfiles() {
  const store = new Map();
  return new Profiles(
    {
      getItem: async (k) => store.get(k) ?? null,
      setItem: async (k, v) => {
        store.set(k, v);
      },
    },
    { available: async () => false },
  );
}

async function setupServer(t) {
  const state = {
    dropWrite: false,
    writeError: null,
    project: {
      id: projectId,
      display_id: "P-1",
      name: "道路质检",
      type_label: "目标检测",
      type_key: "image_detection",
      data_type: "image",
      owner_id: actor.id,
      owner_name: actor.name,
      member_count: 3,
      status: "in_progress",
      ai_enabled: true,
      ai_interactive_enabled: true,
      ml_backend_id: null,
      classes: ["car"],
      tool_bindings: { bbox: { enabled: true } },
      total_tasks: 10,
      completed_tasks: 4,
      review_tasks: 2,
      in_progress_tasks: 4,
      ai_completed_tasks: 1,
      batch_summary: { total: 1, assigned: 1, in_review: 0 },
      due_date: "2026-12-31",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-30T01:00:00Z",
    },
    batch: {
      id: batchId,
      project_id: projectId,
      display_id: "B-1",
      name: "夜班第一批",
      status: "annotating",
      admin_locked: false,
      assigned_user_ids: [],
      total_tasks: 10,
      completed_tasks: 4,
      approved_tasks: 2,
      review_tasks: 2,
      rejected_tasks: 0,
      deadline: null,
      description: "",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-30T01:00:00Z",
    },
    dataset: {
      id: datasetId,
      display_id: "DS-1",
      name: "点云路测集",
      description: "原始描述",
      data_type: "point_cloud",
      is_temporal: false,
      has_scenes: false,
      file_count: 12,
      total_size: 4096,
      created_by: actor.id,
      project_count: 1,
      archived_at: null,
      archived_by: null,
      lifecycle_revision: 1,
      axis_convention: "iso_8855",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-30T01:00:00Z",
    },
    source: {
      id: sourceId,
      dataset_id: datasetId,
      location_id: locationId,
      name: "主目录来源",
      enabled: true,
      unregistered_at: null,
      ownership_mode: "reference",
      effective_cache_policy: "metadata_only",
      cache_policy: "metadata_only",
      location_cache_policy: "metadata_only",
      relative_path: "lidar/2026",
      mode: "inventory",
      recursive: true,
      include_globs: [],
      exclude_globs: [],
      config_revision: 2,
      policy_revision: 1,
    },
    scan: {
      id: scanRunId,
      source_id: sourceId,
      status: "queued",
      created: true,
      counts: { file_count: 0 },
      created_at: "2026-12-30T02:00:00Z",
    },
    failed: [
      {
        id: failedId,
        project_id: projectId,
        project_name: "道路质检",
        task_id: taskId,
        task_display_id: "T-1",
        error_type: "timeout",
        message: "inference timed out",
        backend_name: "yolo-v8",
        ml_backend_id: null,
        model_version: "v1",
        retry_count: 0,
        last_retry_at: null,
        dismissed_at: null,
        created_at: "2026-12-30T01:00:00Z",
      },
    ],
    run: {
      id: runId,
      project_id: projectId,
      dataset_id: frozenId,
      name: "yolo-exp-1",
      status: "training",
      task: "detect",
      current_attempt_id: attemptId,
      config_digest: "sha256:abc",
      config: { framework: "ultralytics", base_model: "yolo11n", epochs: 50, parameters: {} },
      metrics: {},
      progress: { current_epoch: 5, total_epochs: 50 },
      created_at: "2026-12-30T01:00:00Z",
      updated_at: "2026-12-30T01:05:00Z",
    },
    attempts: [
      {
        id: attemptId,
        run_id: runId,
        ordinal: 1,
        status: "training",
        started_at: "2026-12-30T01:00:00Z",
      },
    ],
    policy: {
      id: policyId,
      project_id: projectId,
      task: "detect",
      enabled: true,
      revision: 3,
      state: "idle",
      message: "等待新样本",
      config: {
        parent_id: frozenId,
        min_changed_samples: 50,
        check_interval_minutes: 60,
        cooldown_minutes: 1440,
        template: { framework: "ultralytics", base_model: "yolo11n" },
      },
      updated_at: "2026-12-30T01:00:00Z",
    },
    writes: [],
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = req.method;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const reply = (code, data) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    const isWrite =
      method === "PATCH" ||
      method === "PUT" ||
      method === "DELETE" ||
      (method === "POST" && !path.endsWith("/query"));
    if (isWrite) {
      state.writes.push({
        method,
        path: path + url.search,
        body,
        key: req.headers["idempotency-key"],
      });
      if (state.dropWrite) return res.destroy();
      if (state.writeError) {
        const [code, detail] = state.writeError;
        state.writeError = null;
        return reply(code, { detail });
      }
    }

    if (method === "GET" && path === "/auth/me") return reply(200, actor);
    if (method === "GET" && path === "/projects/query")
      return reply(200, { items: [state.project], total: 1, next_cursor: null, has_more: false });
    if (method === "GET" && path === `/projects/${projectId}/access`)
      return reply(200, {
        user_id: actor.id,
        project_id: projectId,
        is_manager: true,
        capabilities: ["project.read", "project.manage", "task.read", "member.read"],
      });

    if (method === "GET" && path === `/projects/${projectId}`) return reply(200, state.project);
    if (method === "PATCH" && path === `/projects/${projectId}`) {
      state.project = {
        ...state.project,
        ...body,
        updated_at: "2026-12-30T03:00:00Z",
      };
      return reply(200, state.project);
    }
    if (method === "GET" && path === `/projects/${projectId}/batches`)
      return reply(200, [state.batch]);
    if (method === "GET" && path === `/projects/${projectId}/batches/unclassified-count`)
      return reply(200, { count: 0 });
    if (method === "GET" && path === `/projects/${projectId}/batches/${batchId}`)
      return reply(200, state.batch);
    if (method === "POST" && path === `/projects/${projectId}/batches/${batchId}/admin-lock`) {
      state.batch = { ...state.batch, admin_locked: true, updated_at: "2026-12-30T03:10:00Z" };
      return reply(200, state.batch);
    }
    if (method === "POST" && path === `/projects/${projectId}/batches/${batchId}/admin-unlock`) {
      state.batch = { ...state.batch, admin_locked: false, updated_at: "2026-12-30T03:20:00Z" };
      return reply(200, state.batch);
    }

    if (method === "GET" && path === "/datasets")
      return reply(200, { items: [state.dataset], total: 1, has_more: false, next_cursor: null });
    if (method === "GET" && path === `/datasets/${datasetId}`) return reply(200, state.dataset);
    if (method === "GET" && path === `/datasets/${datasetId}/workbench`)
      return reply(200, {
        dataset_id: datasetId,
        projects: [],
        sources: [state.source],
        availability_counts: {},
      });
    if (method === "PUT" && path === `/datasets/${datasetId}`) {
      state.dataset = {
        ...state.dataset,
        ...body,
        updated_at: "2026-12-30T04:00:00Z",
      };
      return reply(200, state.dataset);
    }
    if (method === "GET" && path === "/dataset-sources")
      return reply(200, { items: [state.source], total: 1, has_more: false, next_cursor: null });
    if (method === "GET" && path === `/dataset-sources/${sourceId}`)
      return reply(200, state.source);
    if (method === "GET" && path === `/storage-locations/${locationId}`)
      return reply(200, { id: locationId, name: "本地盘", kind: "local", enabled: true });
    if (method === "GET" && path === `/dataset-sources/${sourceId}/scans`)
      return reply(200, { items: [], total: 0, has_more: false, next_cursor: null });
    if (method === "GET" && path === `/dataset-sources/${sourceId}/active-registration`)
      return reply(200, null);
    if (method === "POST" && path === `/dataset-sources/${sourceId}/scans`) {
      return reply(202, state.scan);
    }
    if (method === "GET" && path === `/dataset-scans/${scanRunId}`) {
      return reply(200, { ...state.scan, status: "running", counts: { file_count: 5 } });
    }

    if (method === "GET" && path === "/admin/failed-predictions") {
      const includeDismissed = url.searchParams.get("include_dismissed") === "true";
      const items = includeDismissed
        ? state.failed
        : state.failed.filter((f) => f.dismissed_at == null);
      return reply(200, { items, total: items.length, has_more: false, next_cursor: null });
    }
    if (method === "POST" && path === `/admin/failed-predictions/${failedId}/retry`) {
      state.failed[0].retry_count++;
      return reply(202, { status: "queued", failed_id: failedId });
    }
    if (method === "POST" && path === `/admin/failed-predictions/${failedId}/dismiss`) {
      state.failed[0].dismissed_at = "2026-12-30T05:00:00Z";
      return reply(200, {
        status: "dismissed",
        failed_id: failedId,
        dismissed_at: state.failed[0].dismissed_at,
      });
    }
    if (method === "POST" && path === `/admin/failed-predictions/${failedId}/restore`) {
      state.failed[0].dismissed_at = null;
      return reply(200, { status: "restored", failed_id: failedId, dismissed_at: null });
    }

    if (method === "GET" && path === `/projects/${projectId}/training-runs`)
      return reply(200, { items: [state.run], total: 1, has_more: false, next_cursor: null });
    if (method === "GET" && path === `/projects/${projectId}/training-runs/${runId}`)
      return reply(200, {
        run: state.run,
        attempts: state.attempts,
        registered_models: [],
        registration_eligibility: { qualified: false, reason: "running" },
      });
    if (method === "POST" && path === `/projects/${projectId}/training-runs/${runId}/cancel`) {
      state.run = { ...state.run, status: "cancelled" };
      return reply(200, state.run);
    }
    if (method === "POST" && path === `/projects/${projectId}/training-runs/${runId}/resume`) {
      state.run = { ...state.run, status: "queued" };
      state.attempts.unshift({
        id: "10000000-0000-4000-8000-000000000099",
        run_id: runId,
        ordinal: 2,
        status: "queued",
        started_at: "2026-12-30T06:00:00Z",
      });
      return reply(202, state.run);
    }
    if (method === "GET" && path === `/projects/${projectId}/learning-policy`)
      return reply(200, state.policy);
    if (method === "POST" && path === `/projects/${projectId}/learning-policy/check`) {
      return reply(200, state.policy);
    }
    if (method === "POST" && path === `/projects/${projectId}/learning-policy/disable`) {
      state.policy = { ...state.policy, enabled: false, revision: state.policy.revision + 1 };
      return reply(200, state.policy);
    }

    reply(404, { detail: `unhandled ${method} ${path}` });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const app = new Client(makeProfiles(), () => {});
  await app.start({ YOAO_BASE_URL: url, YOAO_API_KEY: "test-key" });
  return { app, state };
}

async function pickOption(app, matcher) {
  assert.equal(app.panel, "options", `expected options, got ${app.panel} (${app.error})`);
  const idx = app.picker.menu.items.findIndex((item) =>
    typeof matcher === "string" ? item.label === matcher : matcher.test(item.label),
  );
  assert.ok(
    idx >= 0,
    `option ${matcher} not found in ${app.picker.menu.items.map((i) => i.label)}`,
  );
  await app.pressOption(idx);
}

test("projects & batches: update project config (PATCH), batch lock/unlock, validation, stale state, cancel, and drop", async (t) => {
  const { app, state } = await setupServer(t);
  assert.throws(() => validateProjectName("  "), /项目名称/);
  assert.throws(() => validateDueDate("2025-02-29"), /公历日期/);
  assert.equal(validateDueDate("  "), null);
  assert.throws(() => validateLockReason(" "), /锁定原因/);
  assert.throws(
    () => batchLockReview(projectId, { ...state.batch, status: "archived" }, actor, true, "x"),
    /归档/,
  );

  await app.key("w");
  await pickOption(app, "项目资料");
  assert.equal(app.display.title, "项目信息");

  await app.key("a");
  await pickOption(app, "修改项目名称");
  await app.submit("道路质检-v2");
  assert.equal(app.display.kind, "confirm");
  await app.key("escape");
  assert.equal(app.display.title, "项目信息");
  assert.equal(state.writes.length, 0);

  await app.key("a");
  await pickOption(app, "修改项目名称");
  await app.submit("道路质检-v2");
  state.project.updated_at = "2026-12-30T02:99:99Z";
  await app.key("y");
  assert.match(app.error, /状态已过期/);
  assert.equal(state.writes.length, 0);

  await app.key("r");
  await app.key("a");
  await pickOption(app, "修改项目名称");
  await app.submit("道路质检-v2");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "PATCH");
  assert.deepEqual(state.writes.at(-1).body, { name: "道路质检-v2" });
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已更新并核验/);
  await app.key("escape");
  assert.match(app.display.summary, /道路质检-v2/);

  await app.key("a");
  await pickOption(app, "更改项目状态");
  await pickOption(app, "切换为「已完成」");
  await app.key("y");
  assert.deepEqual(state.writes.at(-1).body, { status: "completed" });
  await app.key("escape");
  assert.match(app.display.summary, /已完成/);

  const batchRowIdx = app.display.items.findIndex((i) => i.id === "batches");
  app.display.row = batchRowIdx;
  await app.key("enter");
  assert.equal(app.display.title, "项目批次与未归类任务");
  await app.key("a");
  await pickOption(app, "管理员锁定此批次");
  await app.submit("复核标注标准");
  await app.key("y");
  assert.equal(state.writes.at(-1).path, `/projects/${projectId}/batches/${batchId}/admin-lock`);
  assert.deepEqual(state.writes.at(-1).body, { reason: "复核标注标准" });
  await app.key("escape");
  assert.equal(app.display.items[0].values.locked, "是");

  await app.key("a");
  await pickOption(app, "解除批次管理员锁定");
  state.dropWrite = true;
  const writesBeforeDrop = state.writes.length;
  await app.key("y");
  assert.match(app.error, /待核对/);
  assert.equal(state.writes.length, writesBeforeDrop + 1);
  state.dropWrite = false;
  await app.key("y");
  assert.equal(state.writes.length, writesBeforeDrop + 1);

  await app.key("a");
  await pickOption(app, "解除批次管理员锁定");
  await app.key("y");
  assert.equal(app.display.kind, "receipt");
  await app.key("escape");
  assert.equal(app.display.items[0].values.locked, "否");
});

test("datasets & sources: PUT dataset metadata/axis with Idempotency-Key and POST source scan 202 with stale checks", async (t) => {
  const { app, state } = await setupServer(t);
  assert.throws(() => validateDatasetName(""), /数据集名称/);
  assert.deepEqual(
    datasetActions({ ...state.dataset, archived_at: "2026-12-30T00:00:00Z" }, actor),
    [],
  );
  assert.deepEqual(sourceActions(state.dataset, { ...state.source, enabled: false }, actor), []);

  await app.key("b");
  await app.key("enter");
  assert.equal(app.display.title, "数据集详情");

  await app.key("a");
  await pickOption(app, "修改点云默认坐标系");
  await pickOption(app, /KITTI camera/);
  assert.equal(app.display.kind, "confirm");
  await app.key("y");
  const putReq = state.writes.at(-1);
  assert.equal(putReq.method, "PUT");
  assert.equal(putReq.path, `/datasets/${datasetId}`);
  assert.deepEqual(putReq.body, { axis_convention: "kitti_camera" });
  assert.match(putReq.key, /^[a-f\d-]{36}$/i);
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已更新并核验/);
  await app.key("escape");

  await app.key("a");
  await pickOption(app, "修改数据集名称");
  await app.submit("点云新名");
  state.dataset.updated_at = "2026-12-30T09:00:00Z";
  const writesBefore = state.writes.length;
  await app.key("y");
  assert.match(app.error, /状态已过期/);
  assert.equal(state.writes.length, writesBefore);

  const srcIdx = app.display.items.findIndex((i) => i.id === "sources");
  app.display.row = srcIdx;
  await app.key("enter");
  await app.key("enter");
  assert.equal(app.display.title, "目录来源详情");

  await app.key("a");
  await pickOption(app, "启动目录扫描");
  state.source.config_revision = 99;
  const writesBeforeScan = state.writes.length;
  await app.key("y");
  assert.match(app.error, /状态已过期/);
  assert.equal(state.writes.length, writesBeforeScan);

  await app.key("r");
  await app.key("a");
  await pickOption(app, "启动目录扫描");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "POST");
  assert.equal(state.writes.at(-1).path, `/dataset-sources/${sourceId}/scans`);
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.summary, /状态：running/);
});

test("preannotation failures & training runs & learning policy: retry/dismiss/restore, cancel/resume, policy check/disable", async (t) => {
  const { app, state } = await setupServer(t);
  for (const status of ["queued", "preparing", "training", "evaluating", "uploading"]) {
    const labels = trainingRunActions(projectId, { ...state.run, status }, actor).map(
      (a) => a.label,
    );
    assert.deepEqual(labels, ["取消此训练实验"]);
    assert.equal(
      trainingRunReview(projectId, { ...state.run, status }, actor, "cancel").actionLabel,
      "确认取消实验",
    );
  }
  for (const status of ["cancelling", "lost", "succeeded", "failed", "cancelled", "running"]) {
    assert.throws(
      () => trainingRunReview(projectId, { ...state.run, status }, actor, "cancel"),
      /支持取消/,
    );
  }
  for (const status of ["failed", "cancelled"]) {
    const labels = trainingRunActions(projectId, { ...state.run, status }, actor).map(
      (a) => a.label,
    );
    assert.deepEqual(labels, ["恢复（续训）此实验"]);
  }
  for (const status of ["training", "uploading", "lost", "succeeded"]) {
    assert.throws(
      () => trainingRunReview(projectId, { ...state.run, status }, actor, "resume"),
      /支持恢复续训/,
    );
  }

  await app.key("m");
  const failIdx = app.display.items.findIndex((i) => i.values.name === "预测失败项");
  app.display.row = failIdx;
  await app.key("enter");
  assert.equal(app.display.title, "预测失败项");

  await app.key("a");
  await pickOption(app, "重试此失败预测");
  await app.key("y");
  assert.equal(state.writes.at(-1).path, `/admin/failed-predictions/${failedId}/retry`);
  assert.equal(app.display.kind, "receipt");
  await app.key("escape");

  await app.key("a");
  await pickOption(app, "隐藏（忽略）此失败记录");
  await app.key("y");
  assert.equal(state.writes.at(-1).path, `/admin/failed-predictions/${failedId}/dismiss`);
  await app.key("escape");
  assert.equal(app.display.items.length, 0);

  await app.key("f");
  await pickOption(app, "包含已隐藏");
  assert.equal(app.display.items.length, 1);
  await app.key("a");
  await pickOption(app, "恢复此已隐藏失败记录");
  await app.key("y");
  assert.equal(state.writes.at(-1).path, `/admin/failed-predictions/${failedId}/restore`);
  await app.key("escape");
  assert.equal(app.display.items[0].values.status, "待处理");

  await app.key("escape");
  await app.key("escape");
  await app.key("w");
  await pickOption(app, "项目资料");
  const learnIdx = app.display.items.findIndex((i) => i.id === "learning");
  app.display.row = learnIdx;
  await app.key("enter");
  const expIdx = app.display.items.findIndex((i) => i.values.name === "实验与尝试");
  app.display.row = expIdx;
  await app.key("enter");
  await app.key("enter");
  assert.equal(app.display.title, "训练实验详情");

  await app.key("a");
  await pickOption(app, "取消此训练实验");
  state.run.status = "succeeded";
  const writesBeforeRun = state.writes.length;
  await app.key("y");
  assert.match(app.error, /状态已过期/);
  assert.equal(state.writes.length, writesBeforeRun);

  state.run.status = "uploading";
  await app.key("r");
  await app.key("a");
  await pickOption(app, "取消此训练实验");
  await app.key("y");
  assert.equal(state.writes.at(-1).path, `/projects/${projectId}/training-runs/${runId}/cancel`);
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.summary, /cancelled/);
  await app.key("escape");

  await app.key("a");
  await pickOption(app, "恢复（续训）此实验");
  await app.key("y");
  assert.equal(state.writes.at(-1).path, `/projects/${projectId}/training-runs/${runId}/resume`);
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.summary, /queued/);
  await app.key("escape");

  await app.key("escape");
  await app.key("escape");
  const autoIdx = app.display.items.findIndex((i) => i.values.name === "自动化");
  app.display.row = autoIdx;
  await app.key("enter");
  assert.equal(app.display.title, "自动训练");

  await app.key("a");
  await pickOption(app, "停用自动训练策略");
  state.policy.revision = 9;
  const writesBeforePol = state.writes.length;
  await app.key("y");
  assert.match(app.error, /状态已过期/);
  assert.equal(state.writes.length, writesBeforePol);

  await app.key("r");
  await app.key("a");
  await pickOption(app, "立即检查自动训练触发条件");
  await app.key("y");
  assert.equal(
    state.writes.at(-1).path,
    `/projects/${projectId}/learning-policy/check?task=detect`,
  );
  await app.key("escape");

  await app.key("a");
  await pickOption(app, "停用自动训练策略");
  await app.key("y");
  assert.equal(
    state.writes.at(-1).path,
    `/projects/${projectId}/learning-policy/disable?task=detect&expected_revision=9`,
  );
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.summary, /已关闭/);
  await app.key("escape");
  assert.match(app.display.summary, /已关闭/);
});
