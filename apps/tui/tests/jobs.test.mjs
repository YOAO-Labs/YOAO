import assert from "node:assert/strict";
import { test } from "node:test";
import { asyncRef, jobDetail, jobMenu, jobPage } from "../src/features/jobs.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const jobId = "11111111-0000-4000-8000-000000000001";
const projectId = "22222222-0000-4000-8000-000000000002";
const taskId = "33333333-0000-4000-8000-000000000003";
const attemptId = "44444444-0000-4000-8000-000000000004";
const created = "2026-11-01T14:23:43+00:00";
const signed = "https://storage.example/hidden.zip?X-Amz-Signature=private";
const opaque = "a/+=?&%甲";
const base = { id: jobId, project_id: projectId, created_at: created, status: "running" };
const job = {
  ...base,
  kind: "export",
  progress_pct: 33,
  payload: { token: "private" },
  result: {},
};
const video = { ...base, task_id: taskId, model_key: "tracker", from_frame: 0, to_frame: 42 };
const run = { ...base, name: "试验", status: "training", current_attempt_id: attemptId };
const attempts = [{ id: taskId }, { id: attemptId }];
const file = {
  download_url: signed,
  expires_at: "2099-02-03T03:00:00.123456+00:00",
  size_bytes: 1234,
  file_count: 4,
  object_key: "private",
};

function source(label, project = projectId) {
  return jobMenu(project).find((item) => item.label.includes(label)).source;
}

function last(...items) {
  return { items, has_more: false, next_cursor: null };
}

function get(args, path) {
  assert.equal(args.length, 1, "no body or mutation on job reads");
  const url = new URL(args[0], "https://platform.example");
  assert.equal(url.pathname, path);
  return url.searchParams;
}

function fact(row, label) {
  return row.facts.find((item) => item.label === label)?.value;
}

function safe(data) {
  assert.doesNotMatch(
    JSON.stringify(data),
    /storage\.example|hidden\.zip|private|Signature|\\u001b/i,
  );
}

test("global jobs and project prediction history use separate filters and preserve opaque cursors", async () => {
  const general = await jobPage(
    async (...args) => {
      const query = get(args, "/async-jobs");
      assert.equal(query.has("project_id"), false);
      assert.equal(query.has("kind"), false);
      assert.equal(query.get("include_total"), "true");
      return { items: [{ ...job, result: file }], has_more: true, next_cursor: opaque, total: 33 };
    },
    source("通用", null),
    null,
  );
  assert.equal(general.total, 33);
  assert.equal(general.nextCursor, opaque);
  safe(general);

  const prediction = {
    ...job,
    kind: "batch_predict",
    status: "completed",
    result: { ...file, success_count: 14, failed_count: 2 },
  };
  const page = await jobPage(
    async (...args) => {
      const query = get(args, "/async-jobs");
      assert.equal(query.get("project_id"), projectId);
      assert.deepEqual(query.getAll("kind").sort(), [
        "batch_predict",
        "prediction_retry",
        "predictions_import",
      ]);
      assert.equal(query.get("cursor"), opaque);
      assert.equal(query.get("include_total"), "false");
      return last(prediction);
    },
    source("预标注"),
    opaque,
  );
  const detail = await jobDetail(async (...args) => {
    get(args, `/async-jobs/${jobId}`);
    return prediction;
  }, page.items[0].ref);
  assert.equal(detail.active, false);
  assert.equal(fact(detail, "失败数"), "2");
  assert.equal(detail.download, undefined);
  safe([page, detail]);
  await assert.rejects(
    jobDetail(async () => job, page.items[0].ref),
    /作业/,
  );
});

const observation = {
  schema: 1,
  execution_id: taskId,
  stage: "copying",
  unit: "objects",
  completed: 17,
  sequence: 2,
  observed_at: "2026-11-01T14:40:00Z",
  idle_seconds: 900,
  attention_after_seconds: 900,
};
const storage = {
  ...job,
  kind: "storage_migration_copy",
  project_id: null,
  progress_pct: 0,
  started_at: "2026-11-01T14:24:00Z",
  last_progress_at: "2026-11-01T14:25:00Z",
  progress_observation: observation,
};

test("存储作业以服务器提交的阶段和单位显示进展，满 15 分钟才提醒核对", async () => {
  const page = await jobPage(async () => last(storage), source("通用", null), null);
  const row = page.items[0];
  assert.match(row.values.progress, /核对.*复制对象.*17 个对象/);
  assert.equal(fact(row, "最后推进时间"), storage.last_progress_at);
  assert.equal(fact(row, "服务器观测时间"), observation.observed_at);
  assert.equal(fact(row, "距最后推进"), "900 秒");
  assert.match(fact(row, "进展提醒"), /15 分钟.*不能据此/);
  assert.doesNotMatch(JSON.stringify(page), /0%/);
  for (const [kind, stage, unit, progress] of [
    ["dataset_scan", "validating", "directories", "校验扫描结果 · 0 个目录"],
    ["dataset_scan", "scanning", "pages", "扫描目录 · 0 页"],
    ["dataset_registration", "preflight", "entries", "登记预检 · 0 条登记项"],
    ["storage_usage", "enumerating", "pages", "读取清单 · 0 页"],
    ["storage_migration_inventory", "publishing", "records", "发布结果 · 0 条清单记录"],
    ["storage_migration_copy", "verifying", "objects", "核验对象 · 0 个对象"],
  ]) {
    const detail = await jobDetail(
      async () => ({
        ...storage,
        kind,
        last_progress_at: "2026-11-01T14:25:01Z",
        progress_observation: { ...observation, stage, unit, completed: 0, idle_seconds: 899 },
      }),
      row.ref,
    );
    assert.equal(fact(detail, "已提交进展"), progress);
    assert.equal(fact(detail, "进展提醒"), undefined);
  }
  const pending = await jobDetail(async () => ({ ...storage, status: "pending" }), row.ref);
  assert.match(fact(pending, "已提交进展"), /等待执行/);
  assert.equal(fact(pending, "最后推进时间"), undefined);
  assert.equal(fact(pending, "进展提醒"), undefined);
  const ended = await jobDetail(async () => ({ ...storage, status: "completed" }), row.ref);
  assert.equal(fact(ended, "最后推进时间"), storage.last_progress_at);
  assert.equal(fact(ended, "进展提醒"), undefined);
  assert.match(fact(ended, "记录范围"), /结束前/);
});

test("无效或不匹配的观测不显示提交量，不用更新时间、心跳或百分比推断停滞", async () => {
  const invalid = [
    { progress_observation: null },
    { last_progress_at: null },
    { last_progress_at: signed },
    { started_at: "2026-11-01T14:26:00Z" },
    { created_at: "2026-11-01T14:26:00Z" },
    { kind: "storage_usage" },
    ...[
      { schema: 2 },
      { stage: "__proto__" },
      { unit: "pages" },
      { execution_id: signed },
      { sequence: 0 },
      { completed: -1 },
      { completed: 1.2 },
      { observed_at: "2026-11-01T14:24:59Z", idle_seconds: 0 },
      { idle_seconds: 950 },
      { idle_seconds: null },
      { attention_after_seconds: 60 },
    ].map((patch) => ({ progress_observation: { ...observation, ...patch } })),
  ];
  for (const patch of invalid) {
    const detail = await jobDetail(
      async () => ({ ...storage, updated_at: created, result: { stage: "copying" }, ...patch }),
      asyncRef(jobId),
    );
    assert.match(fact(detail, "已提交进展"), /暂无可核对/);
    assert.equal(fact(detail, "进展提醒"), undefined);
    assert.equal(fact(detail, "最后推进时间"), undefined);
    assert.doesNotMatch(JSON.stringify(detail), /17 个对象|0%/);
    safe(detail);
  }
});

test("预标注列表和通用回执按美元保留四位费用，空值和无效金额不当作零", async () => {
  for (const [total_cost, expected] of [
    ["0.0000", "0.0000"],
    ["0.0063", "0.0063"],
    [1.7, "1.7000"],
    [0, "0.0000"],
    [" ", undefined],
    [null, undefined],
    [signed, undefined],
    [false, undefined],
    ["Infinity", undefined],
  ]) {
    const prediction = { ...job, kind: "batch_predict", result: { total_cost } };
    const page = await jobPage(async () => last(prediction), source("预标注"), null);
    const detail = await jobDetail(async () => prediction, asyncRef(jobId));
    assert.equal(fact(page.items[0], "成本（美元）"), expected);
    assert.equal(fact(detail, "成本（美元）"), expected);
    safe([page, detail]);
  }
});

test("学习作业只使用有效的载荷 ID，缺少目标时仍可核对作业，不从结果猜测尝试", async () => {
  for (const [kind, field, label] of [
    ["sample_evaluation", "evaluation_id", "评估 ID"],
    ["active_learning_round", "round_id", "轮次 ID"],
  ]) {
    const related = {
      ...job,
      kind,
      payload: { [field]: taskId, attempt_id: attemptId, name: signed },
      result: { [field]: jobId, attempt_id: jobId },
    };
    const page = await jobPage(async () => last(related), source("通用"), null);
    assert.equal(fact(page.items[0], label), taskId);
    assert.equal(fact(page.items[0], "执行尝试 ID"), attemptId);
    safe(page);
    for (const [patch, resource, attempt] of [
      [{ payload: { [field]: taskId } }, taskId, undefined],
      [{ payload: { [field]: signed, attempt_id: attemptId } }, undefined, attemptId],
      [{ payload: { [field]: taskId, attempt_id: signed } }, taskId, undefined],
      [{ project_id: null }, taskId, attemptId],
    ]) {
      const detail = await jobDetail(async () => ({ ...related, ...patch }), asyncRef(jobId));
      assert.equal(fact(detail, label), resource);
      assert.equal(fact(detail, "执行尝试 ID"), attempt);
      assert.equal(detail.target, undefined);
      assert.equal(fact(detail, "作业 ID"), jobId);
      assert.ok(fact(detail, "关联尝试"));
      safe(detail);
    }
  }
});

test("accepted export IDs are read-only; failed, cancelled and unknown states never poll or offer a stale file", async () => {
  const ref = asyncRef(jobId);
  for (const status of ["pending", "running", "failed", "cancelled", "queued", "__proto__"]) {
    const detail = await jobDetail(async (...args) => {
      get(args, `/async-jobs/${jobId}`);
      return { ...job, status, result: file, error_message: `读取失败\x1b[31m ${signed}` };
    }, ref);
    assert.equal(detail.active, ["pending", "running"].includes(status), status);
    assert.equal(fact(detail, "作业 ID"), jobId);
    assert.match(fact(detail, "错误"), /读取失败/);
    assert.equal(detail.download, undefined);
    if (status === "queued") assert.match(fact(detail, "状态"), /未知.*queued/);
    safe(detail);
  }
});

test("only completed exports with live receipts expose download data, never as display text", async () => {
  const read = (result) =>
    jobDetail(
      async () => ({ ...job, status: "completed", result, project_name: signed }),
      asyncRef(jobId),
    );
  const { download, ...visible } = await read(file);
  assert.equal(download.url, signed);
  assert.equal(download.size, 1234);
  assert.equal(download.expiresAt, file.expires_at);
  assert.equal(fact(visible, "文件数"), "4");
  assert.equal(visible.active, false);
  safe([visible, download.name]);
  for (const partial of [
    { download_url: null },
    { expires_at: null },
    { expires_at: "invalid" },
    { expires_at: "2001-01-01T00:00:00Z" },
    { size_bytes: -1 },
  ]) {
    const receipt = await read({ ...file, ...partial });
    assert.equal(receipt.download, undefined);
    assert.equal(fact(receipt, "状态"), "已完成");
    assert.ok(fact(receipt, "无法下载"));
    safe(receipt);
  }
});

test("video tracking uses its task-scoped receipt, not the general job status machine", async () => {
  const page = await jobPage(
    async (...args) => {
      const query = get(args, "/video-tracker-jobs");
      assert.equal(query.get("project_id"), projectId);
      assert.equal(query.has("include_total"), false);
      return { items: [video], counts: { running: 1 }, next_cursor: opaque };
    },
    source("视频"),
    null,
  );
  assert.equal(page.nextCursor, opaque);
  assert.equal(page.total, null);
  const ref = page.items[0].ref;
  for (const status of [
    "queued",
    "running",
    "completed",
    "failed",
    "pending_review",
    "partially_reviewed",
    "accepted",
    "discarded",
    "cancelled",
    "pending",
  ]) {
    const detail = await jobDetail(async (...args) => {
      get(args, `/video-tracker-jobs/${jobId}`);
      return { ...video, status, prompt: { raw: "private" } };
    }, ref);
    assert.equal(detail.active, status === "queued" || status === "running", status);
    assert.equal(fact(detail, "作业 ID"), jobId);
    assert.equal(fact(detail, "任务 ID"), taskId);
    assert.equal(fact(detail, "帧范围"), "0–42");
    safe(detail);
  }
  await assert.rejects(
    jobDetail(async () => ({ ...video, task_id: projectId }), ref),
    /作业/,
  );
});

async function trainingRef() {
  const page = await jobPage(
    async (...args) => {
      const query = get(args, "/training/runs");
      assert.equal(query.get("state"), "all");
      assert.equal(query.get("project_id"), projectId);
      return last({ run, project_name: "图像" });
    },
    source("训练"),
    null,
  );
  return page.items[0].ref;
}

test("training keeps recoverable lost attempts active and rejects stale runs and attempts", async () => {
  const ref = await trainingRef();
  const active = [
    "queued",
    "preparing",
    "training",
    "evaluating",
    "uploading",
    "cancelling",
    "lost",
  ];
  for (const status of [...active, "failed", "succeeded", "cancelled", "running"]) {
    const detail = await jobDetail(async (...args) => {
      get(args, `/projects/${projectId}/training-runs/${jobId}`);
      return { run: { ...run, status, config: { key: "private" } }, attempts };
    }, ref);
    assert.equal(detail.active, active.includes(status), status);
    assert.equal(fact(detail, "作业 ID"), jobId);
    safe(detail);
  }
  await assert.rejects(
    jobDetail(async () => ({ run, attempts: [{ id: jobId }] }), ref),
    /作业/,
  );
  await assert.rejects(
    jobDetail(async () => ({ run: { ...run, project_id: taskId }, attempts }), ref),
    /作业/,
  );
  const fresh = await jobDetail(
    async () => ({ run: { ...run, current_attempt_id: null }, attempts: [] }),
    ref,
  );
  assert.equal(fresh.logs, undefined);
});

test("training logs page forward through retention gaps and bound and scrub every display field", async () => {
  const ref = await trainingRef();
  const { logs } = await jobDetail(async () => ({ run, attempts }), ref);
  const entries = [
    `epoch 1\x1b[0m ${signed}`,
    "Bearer private",
    "api_key=private",
    "ak_private",
    "password: private",
    "/hidden.zip?signature=private",
    '{"payload":"private"}',
    "甲".repeat(511) + "𐄁" + "乙".repeat(8000),
  ].map((text, i) => ({ sequence: i + 1, captured_at: created, text }));
  const read = async (...args) => {
    const query = get(
      args,
      `/projects/${projectId}/training-runs/${jobId}/attempts/${attemptId}/logs`,
    );
    const limit = Number(query.get("limit"));
    assert.ok(limit > 0 && limit <= 120);
    assert.equal(query.has("before"), false);
    const after = query.get("after");
    if (after === "0")
      return { attempt_id: attemptId, items: entries, has_more: true, next_cursor: 14 };
    assert.equal(after, "14");
    return {
      attempt_id: attemptId,
      items: [{ sequence: 15, captured_at: created, text: "done" }],
      has_more: false,
      next_cursor: 15,
    };
  };
  const first = await jobPage(read, logs, null);
  assert.match(first.items[0].values.value, /epoch 1/);
  assert.equal(first.items[0].ref, undefined);
  const end = first.items.at(-1);
  assert.ok(end.values.value.length < 600 && end.values.value.isWellFormed());
  assert.match(fact(end, "日志"), /截断/);
  safe(first);
  const second = await jobPage(read, logs, first.nextCursor);
  assert.equal(second.items[0].values.value, "done");
  assert.equal(second.nextCursor, null);
  for (const invalid of [
    { attempt_id: jobId },
    { next_cursor: 0 },
    { items: Array(121).fill(entries[0]) },
  ]) {
    await assert.rejects(
      jobPage(
        async () => ({
          attempt_id: attemptId,
          items: [],
          has_more: true,
          next_cursor: 1,
          ...invalid,
        }),
        logs,
        null,
      ),
      /作业/,
    );
  }
});

test("missing or mismatched receipts, bad pagination and authorization failure cannot become successes", async () => {
  const ref = asyncRef(jobId);
  for (const bad of [
    null,
    { ...job, id: taskId },
    { ...job, status: null },
    { ...job, result: [] },
    { ...job, progress_pct: 101 },
  ]) {
    await assert.rejects(
      jobDetail(async () => bad, ref),
      /作业/,
    );
  }
  for (const bad of [
    last({ ...job, project_id: taskId }),
    { ...last(job), has_more: true },
    { ...last(job), next_cursor: opaque },
  ]) {
    await assert.rejects(
      jobPage(async () => bad, source("通用"), null),
      /作业/,
    );
  }
  const denied = new HttpFailure(403, "没有访问权限");
  let requests = 0;
  await assert.rejects(
    jobDetail(async () => {
      requests++;
      throw denied;
    }, ref),
    (error) => error === denied,
  );
  assert.equal(requests, 1);
});
