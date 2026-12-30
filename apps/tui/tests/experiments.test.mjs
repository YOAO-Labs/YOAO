import assert from "node:assert/strict";
import test from "node:test";
import { experiment, experiments, comparison } from "../src/features/experiments.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const projectId = uuid(1),
  runId = uuid(2),
  current = uuid(3),
  prior = uuid(4);
const base = `/projects/${projectId}/training-runs`;
const actor = { role: "project_admin", id: uuid(5), edition: "team" };
const access = { projectId, capabilities: ["project.manage"], isManager: true };
const time = "2026-10-04T08:23:12.324567Z";
const metric = "metrics/mAP50-95";
const secret = "NOT_FOR_TERMINAL";
const digest = "a".repeat(64);
const cursor = "a/x+==?&";
function detail(id = runId, attemptId = current) {
  return {
    run: {
      id,
      project_id: projectId,
      creator_id: actor.id,
      name: `检测 ${id.slice(-2)}`,
      dataset_id: uuid(6),
      status: "failed",
      current_attempt_id: attemptId,
      created_at: time,
      completed_at: null,
      async_job_id: uuid(7),
      study_id: uuid(8),
      config_digest: digest,
      task: "detect",
      error_message: `保存失败 token=${secret}`,
      metrics: { epoch: 0, values: { [metric]: 0, "train/loss": 0.0000123456789 } },
      origin: {
        kind: "recipe",
        recipe_id: uuid(9),
        revision_id: uuid(10),
        modified: false,
        label: "配方甲",
        digest,
        snapshot_digest: digest,
      },
      config: {
        task: "detect",
        dataset_id: uuid(6),
        base_model: { id: "yolo11n", sha256: digest },
        framework: "ultralytics",
        framework_version: "8.3",
        validation_digest: digest,
        classes: ["杯子", "书"],
        parameters: { epochs: 12, batch: 8 },
        trainer_plugin: {
          entrypoint: [secret],
          requires_gpu: false,
          plugin_id: "train",
          artifact: secret,
        },
        configuration: {
          effective_values: {
            epochs: 12,
            batch: 8,
            lr0: 0.0000123456789,
            amp: false,
            seed: 0,
            workers: 0,
            token: secret,
            options: { endpoint: secret },
            save_dir: `/${secret}`,
          },
          origins: { amp: "user", workers: "inactive" },
          inactive_fields: ["workers"],
          user_values: { amp: false, api_key: secret },
          identity: { schema_id: "v1" },
        },
      },
    },
    attempts: [
      {
        id: attemptId,
        ordinal: 2,
        status: "failed",
        resume_from_id: prior,
        runtime: { device_kind: "gpu", credentials: secret },
        artifacts: {},
        started_at: time,
        completed_at: null,
        failure: {
          stage: "training",
          source: "native",
          code: "cuda_oom",
          diagnostic: `显存不足 https://host/${secret}`,
        },
      },
      {
        id: prior,
        ordinal: 1,
        status: "succeeded",
        runtime: {},
        resume_from_id: null,
        started_at: time,
        completed_at: time,
        artifacts: {
          "best.pt": {
            role: "weights",
            size_bytes: 302,
            sha256: digest,
            key: secret,
            url: `https://host/${secret}`,
          },
          "last.pt": { role: "checkpoint", epoch: 6, sha256: digest, size_bytes: 543, key: secret },
        },
      },
    ],
    registration_eligibility: { qualified: false, reason: "框架不支持", qualification: { secret } },
    registered_models: [{ id: uuid(11), attempt_id: prior, name: "检测模型" }],
  };
}
function page(items, next = null, total = null) {
  return { items, total, has_more: next !== null, next_cursor: next };
}
function reader(handler) {
  return async (path, body) => {
    assert.equal(body, undefined);
    assert.ok(path.startsWith(base));
    assert.doesNotMatch(path, /download|content|\/artifacts|:preflight|\/internal/);
    const [route, query] = path.split("?");
    return handler(route.slice(base.length), new URLSearchParams(query));
  };
}
const load = (route, read, cursor = null) => route.load(read, cursor, actor, access);
const row = (content, id) => content.items.find((r) => r.id === id);
const pick = (content, label) => content.choices.find((c) => c.label === label).link;
const value = (item, label) => item.facts.find((f) => f.label === label)?.value;
const text = (content) => JSON.stringify(content);
const clean = (content) => assert.doesNotMatch(text(content), new RegExp(secret));

async function attempt(id = prior, data = detail()) {
  const read = reader((path) => {
    assert.equal(path, `/${runId}`);
    return data;
  });
  const info = await load(experiment(projectId, runId), read);
  return load(row(info, id).link, read);
}

test("实验搜索、任务、状态、框架与 UTC 日期共同约束后续游标", async () => {
  const { run } = detail();
  let last;
  const read = reader((path, params) => {
    assert.equal(path, "");
    last = Object.fromEntries(params);
    return params.get("cursor") ? page([]) : page([run], cursor, 24);
  });
  let route = experiments(projectId).search.apply("  中文 + &  ");
  for (const filter of ["目标检测", "Ultralytics", "失败", "/ 按创建日期查询（UTC）"])
    route = pick(await load(route, read), filter);
  assert.throws(() => route.search.apply("2026-03-29..2026-01-01"));
  assert.throws(() => route.search.apply("2026-02-29"));
  const filtered = route.search.apply("2026-01-01..2026-04-05");
  const first = await load(filtered, read);
  assert.equal(first.total, 24);
  assert.equal(first.nextCursor, cursor);
  assert.deepEqual(first.items[0].link, { kind: "run", id: runId, projectId });
  assert.equal(first.items[0].values.progress, "0 / 12");
  assert.equal(value(first.items[0], metric), "0");
  clean(first);
  const second = await load(filtered, read, first.nextCursor);
  assert.equal(second.total, null);
  assert.deepEqual(last, {
    limit: "20",
    cursor,
    q: "中文 + &",
    task: "detect",
    status: "failed",
    framework: "ultralytics",
    created_from: "2026-01-01",
    created_to: "2026-04-05",
  });
});

test("项目权限失效、外来实验或执行不能跨范围读取", async () => {
  const info = await attempt();
  for (const route of [
    comparison(projectId),
    experiments(projectId),
    experiment(projectId, runId),
    ...info.items.filter((item) => item.link?.load).map((item) => item.link),
  ]) {
    for (const [who, grant] of [
      [actor, undefined],
      [actor, { ...access, projectId: uuid(99) }],
      [actor, { ...access, isManager: false }],
      [actor, { ...access, capabilities: [] }],
      [{ ...actor, role: "employee" }, access],
    ])
      await assert.rejects(route.load(assert.fail, null, who, grant), { status: 403 });
  }
  assert.throws(() => experiments("../"));
  await assert.rejects(load(experiment(projectId, "../../"), assert.fail), /ID/);
  const data = detail();
  data.run.project_id = uuid(19);
  await assert.rejects(
    load(experiments(projectId), async () => page([data.run])),
    /归属/,
  );
  await assert.rejects(
    load(experiment(projectId, runId), async () => data),
    /归属/,
  );
  await assert.rejects(
    load(row(info, "events").link, async () => ({ attempt_id: current, items: [] })),
    /执行/,
  );
  await assert.rejects(
    load(row(info, "evaluation").link, async () => ({
      provenance: { run_id: runId, attempt_id: current },
    })),
    /执行/,
  );
  const stale = detail();
  stale.attempts.pop();
  stale.registered_models = [];
  await assert.rejects(
    load(row(info, "artifacts").link, async () => stale),
    /重新选择/,
  );
});

test("查看冻结生效参数、来源、历史初始化与回流，不暴露配置或产物定位", async () => {
  const read = reader(() => detail());
  const info = await load(experiment(projectId, runId), read);
  assert.equal(row(info, "dataset").link.kind, "version");
  assert.equal(row(info, "origin").link.kind, "recipe");
  assert.equal(value(row(info, "origin"), "已修改参数"), "否");
  assert.equal(row(info, "job").link.id, uuid(7));
  assert.equal(row(info, "study").link.id, uuid(8));
  assert.equal(row(info, "lineage").link.nodeKind, "run");
  const config = await load(row(info, "config").link, read);
  const param = (key) => config.items.find((item) => item.values.label === key).values;
  assert.equal(param("lr0").value, "0.0000123456789");
  assert.equal(param("amp").value, "否");
  assert.equal(param("amp").source, "自行设置");
  assert.equal(param("workers").group, "未生效参数");
  assert.equal(param("seed").value, "0");
  const now = await load(row(info, current).link, read);
  assert.equal(value(row(now, "attempt"), "续训检查点轮次"), "6");
  assert.equal(row(now, "evaluation"), undefined);
  assert.equal(row(now, `model:${uuid(11)}`), undefined);
  const older = await load(row(info, prior).link, read);
  assert.equal(row(older, `model:${uuid(11)}`).link.kind, "trained");
  assert.equal(row(older, "recovery"), undefined);
  assert.equal(value(row(older, "attempt"), "墙钟耗时（秒）"), "0");
  const artifacts = await load(row(older, "artifacts").link, read);
  assert.equal(value(artifacts.items[0], "原始 SHA256"), digest);
  assert.equal(artifacts.items[0].values.size, "302");
  assert.ok(artifacts.items.every((item) => !item.link));
  clean([config, info, now, older, artifacts]);
  const recovery = row(now, "recovery").link;
  await assert.rejects(
    load(recovery, async () => ({ attempt_id: prior })),
    /已变化/,
  );
  const eligibility = await load(
    recovery,
    reader((path) => {
      assert.equal(path, `/${runId}/recovery`);
      return {
        attempt_id: current,
        eligible: false,
        executor_online: false,
        runtime_compatible: true,
        checkpoint_epoch: 0,
        reasons: ["lease_not_released"],
      };
    }),
  );
  assert.match(text(eligibility), /仍占用资源/);
  assert.equal(eligibility.items.find((i) => i.values.label === "检查点轮次").values.value, "0");
});

test("历史执行使用独立事件序号、日志脱敏页和含保留缺口的遥测游标", async () => {
  const info = await attempt();
  const events = row(info, "events").link;
  const first = await load(
    events,
    reader((path, q) => {
      assert.equal(path, `/${runId}/events`);
      assert.deepEqual(Object.fromEntries(q), { after: "0", attempt_id: prior });
      return {
        attempt_id: prior,
        items: Array.from({ length: 100 }, (_, i) => ({
          sequence: i + 1,
          kind: "epoch",
          epoch: i + 1,
          metrics: { [metric]: 0, "train/loss": 0.123456789 },
        })),
      };
    }),
  );
  assert.equal(first.nextCursor, "100");
  assert.equal(first.total, null);
  assert.equal(value(first.items[0], "train/loss"), "0.123456789");
  await assert.rejects(
    load(
      events,
      async () => ({ attempt_id: prior, items: [{ sequence: 99, kind: "training" }] }),
      first.nextCursor,
    ),
    /序号/,
  );
  const logs = await load(
    row(info, "logs").link,
    reader((path, q) => {
      assert.equal(path, `/${runId}/attempts/${prior}/logs`);
      assert.equal(q.get("after"), "7");
      return {
        attempt_id: prior,
        items: [{ sequence: 8, text: `进度 0 token=${secret}`, captured_at: time }],
        next_cursor: 19,
        has_more: true,
      };
    }),
    "7",
  );
  assert.equal(logs.nextCursor, "19");
  assert.equal(logs.items[0].values.captured, time);
  clean(logs);
  const sample = {
    sequence: 5,
    producer_boot_id: uuid(34),
    captured_at: time,
    received_at: time,
    phase: "training",
    phase_elapsed_seconds: 0.000123456,
    callback_age_seconds: 0,
    progress: {
      completed_epoch: 0,
      total_epochs: 12,
      cycles: [{ epoch: 1, seconds: 0.0043, comparable: false, closing: false }],
      eta: { available: false, sample_count: 0, reason: "insufficient_comparable_cycles" },
    },
    metrics: {
      gpu_utilization: { value: 0 },
      cpu_cores: { value: null, reason: "permission_denied" },
    },
  };
  const telemetry = await load(
    row(info, "telemetry").link,
    reader((path, q) => {
      assert.equal(path, `/${runId}/attempts/${prior}/telemetry`);
      assert.equal(q.get("after"), "4");
      return {
        attempt_id: prior,
        items: [sample],
        gaps: [{ reason: "retention", after: 5, through: 11 }],
        summary: null,
        latest_cursor: 19,
        next_cursor: 11,
        has_more: true,
        metric_definitions: { gpu_utilization: { unit: "percent" }, cpu_cores: { unit: "cores" } },
      };
    }),
    "4",
  );
  assert.equal(telemetry.nextCursor, "11");
  assert.equal(telemetry.items[0].values.gpu, "0");
  assert.equal(value(telemetry.items[0], "采集时间"), time);
  assert.equal(value(telemetry.items[0], "阶段耗时（秒）"), "0.000123456");
  assert.match(text(telemetry), /采样权限不足/);
  assert.match(text(telemetry), /0.0043/);
});

function report(id, attemptId, score = 0.8, compatibility = digest) {
  return {
    identity_status: "verified",
    reasons: [],
    provenance: {
      run_id: id,
      attempt_id: attemptId,
      report_sha256: digest,
      weights_sha256: digest,
    },
    summary: { [metric]: score },
    compatibility_digest: compatibility,
    descriptor: {
      benchmark: {
        classes: ["杯子", "书"],
        validation_digest: compatibility,
        class_space: "frozen_native",
      },
      candidate: { best_epoch: 4, weights_sha256: digest, selection: "native_best" },
      evaluator: {
        framework: "ultralytics",
        implementation: "yolo",
        task: "detection",
        version: "8.3",
        options: { batch: 8, amp: false, endpoint: secret },
      },
      semantics: {
        [metric]: {
          direction: "higher",
          unit: "fraction",
          minimum: 0,
          maximum: 1,
          unavailable_below: 0,
        },
      },
    },
    per_class_available: true,
    per_class: [
      { index: 0, name: "杯子", metrics: { precision: 0, recall: null, "mAP50-95": score } },
    ],
    per_class_total: 2,
    next_cursor: cursor,
    has_more: true,
  };
}

test("执行评估保留身份、原值与分类别空值，翻页不丢不透明游标", async () => {
  const info = await attempt();
  const summary = await load(row(info, "evaluation").link, async () =>
    report(runId, prior, 0.1234567),
  );
  assert.match(text(summary), /0.1234567/);
  clean(summary);
  const classes = pick(summary, "分类别指标");
  const first = await load(classes, async () => report(runId, prior));
  assert.equal(value(first.items[0], "precision"), "0");
  assert.equal(value(first.items[0], "recall"), "—");
  const next = await load(
    classes,
    reader((path, q) => {
      assert.equal(path, `/${runId}/attempts/${prior}/evaluation`);
      assert.equal(q.get("cursor"), cursor);
      return {
        ...report(runId, prior),
        next_cursor: null,
        has_more: false,
        per_class_total: null,
        per_class: [{ index: 1, name: "书", metrics: { recall: 1 } }],
      };
    }),
    first.nextCursor,
  );
  assert.equal(next.total, null);
  assert.equal(next.items[0].id, "1");
});

async function compare(data) {
  const read = reader((path) =>
    path === "" ? page(data.map((e) => e.run)) : data.find((e) => path === `/${e.run.id}`),
  );
  let picker = await load(comparison(projectId), read);
  let hub;
  for (const [i, d] of data.entries()) {
    if (i > 1) picker = await load(row(hub, "add").link, read);
    const attempts = await load(row(picker, d.run.id).link, read);
    const next = await load(row(attempts, d.attempts[1].id).link, read);
    if (!i) picker = next;
    else hub = next;
  }
  return hub;
}

function multi() {
  const data = [0, 1, 2, 3].map((i) => detail(uuid(40 + i), uuid(50 + i)));
  data.forEach((d, i) => {
    d.attempts[1].id = uuid(60 + i);
    d.attempts[0].resume_from_id = d.attempts[1].id;
    d.registered_models = [];
  });
  return data;
}

test("按所选历史执行分组排名：同口径并列、不同轮次参数、不同验证集及缺失评估", async () => {
  const data = multi();
  data[1].run.config.configuration.effective_values.batch = 16;
  const hub = await compare(data);
  assert.equal(row(hub, "add"), undefined);
  const read = reader((path, q) => {
    const i = data.findIndex((e) => path.startsWith(`/${e.run.id}`));
    const d = data[i],
      id = d.run.id,
      a = d.attempts[1].id;
    if (path === `/${id}`) return d;
    if (path === `/${id}/events`) {
      assert.equal(q.get("attempt_id"), a);
      return {
        attempt_id: a,
        items: [
          {
            sequence: 1,
            kind: "epoch",
            epoch: 4,
            metrics: { [`${metric}(B)`]: 0.3 + i / 10, "metrics/precision": -1 },
          },
        ],
      };
    }
    assert.equal(path, `/${id}/attempts/${a}/evaluation`);
    if (i === 3) throw new HttpFailure(409, "不可用");
    return report(id, a, i === 2 ? 0.95 : 0.7523456, i === 2 ? "b".repeat(64) : digest);
  });
  const scores = await load(row(hub, "scores").link, read);
  const best = scores.items[0],
    last = scores.items[1];
  assert.deepEqual(
    [best.values.A, best.values.B, best.values.C, best.values.D],
    ["0.7523456", "0.7523456", "0.95", "—"],
  );
  assert.equal(best.facts.filter((f) => f.value === "组内并列最优").length, 2);
  assert.match(text(best), /冻结验证基准或原生类别顺序不同/);
  assert.match(text(best), /HTTP 409/);
  assert.doesNotMatch(text(last), /并列最优|落后组内最优/);
  assert.match(text(last), /轮次评估或损失参数不同：batch/);
  assert.doesNotMatch(text(scores), /precision/);
  const inputs = await load(row(hub, "inputs").link, read);
  const batch = inputs.items.find((i) => i.values.label.endsWith("batch"));
  assert.equal(batch.values.A, "8");
  assert.equal(batch.values.B, "16");
  clean([scores, inputs]);
});

test("比较跨满页事件，以最新序号覆盖同轮次；平滑遇间断重置，分割框和掩码不合并", async () => {
  const data = multi().slice(0, 2);
  for (const d of data) d.run.config.task = "segment";
  const hub = await compare(data);
  const mask = `${metric}(M)`,
    box = `${metric}(B)`;
  const read = reader((path, q) => {
    const i = data.findIndex((e) => path.startsWith(`/${e.run.id}`));
    const d = data[i],
      a = d.attempts[1].id;
    if (path.endsWith("/evaluation")) return report(d.run.id, a, i === 0 ? 0 : 0.88);
    if (!path.endsWith("/events")) return d;
    if (q.get("after") === "0")
      return {
        attempt_id: a,
        items: Array.from({ length: 100 }, (_, index) => ({
          sequence: index + 1,
          epoch: 1,
          kind: "epoch",
          metrics: { [mask]: index === 99 ? 0 : 1, [box]: 0.3 },
        })),
      };
    assert.equal(q.get("after"), "100");
    return {
      attempt_id: a,
      items: [
        { sequence: 101, epoch: 2, kind: "epoch", metrics: { [mask]: 1, [box]: 0.4 } },
        { sequence: 102, epoch: 5, kind: "epoch", metrics: { [mask]: 0.89, [box]: 0.92 } },
      ],
    };
  });
  const scores = await load(row(hub, "scores").link, read);
  assert.match(text(scores), /落后组内最优 88 个百分点/);
  const raw = await load(row(hub, "curves").link, read);
  assert.deepEqual(
    raw.items.map((i) => i.values.A),
    ["0", "1", "0.89"],
  );
  assert.equal(value(raw.items[0], "事件序号"), "100");
  const boxes = await load(pick(raw, box), read);
  assert.equal(boxes.items[0].values.A, "0.3");
  const smooth = await load(raw.choices[0].link, read);
  assert.deepEqual(
    smooth.items.map((i) => i.values.A),
    ["0", "0.4", "0.89"],
  );
  assert.equal(value(smooth.items[1], "原值"), "1");
  await assert.rejects(
    load(
      row(hub, "scores").link,
      reader((path, q) => {
        if (path.endsWith("/evaluation")) throw new HttpFailure(403, "拒绝");
        if (path.endsWith("/events")) return { attempt_id: q.get("attempt_id"), items: [] };
        return data.find((d) => path === `/${d.run.id}`);
      }),
    ),
    { status: 403 },
  );
});
