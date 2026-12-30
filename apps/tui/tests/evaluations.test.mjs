import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluation, evaluations } from "../src/features/evaluations.ts";
import { asyncRef, jobDetail } from "../src/features/jobs.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hash = (n) => String(n).repeat(64);
const projectId = id(1);
const actor = { role: "project_admin", id: id(2), edition: "team" };
const access = {
  projectId,
  isManager: true,
  isPersonal: false,
  capabilities: ["project.manage", "task.read"],
};
const now = "2026-12-20T12:34:56.123456+00:00";
const cursor = "不透明+/=&?#";
const secret = "https://private.invalid/data?signature=leaked";
const root = `/projects/${projectId}/sample-evaluations`;
const scores = { tp: 1, fp: 0, fn: 0, precision: 1, recall: 1, f1: 1 };
const emptyScores = { tp: 0, fp: 0, fn: 0, precision: null, recall: null, f1: null };
const truth = { index: 0, class_index: 0, xyxy: [0, 0.123456789, 0.9, 1] };
const maskTruth = {
  index: 0,
  class_index: 0,
  mask_sha256: hash(7),
  area_pixels: 44,
  annotation_id: id(89),
  annotation_version: 2,
  rasterizer: "pixel-center",
  rle: { size: [12, 16], counts: "leaked" },
};

function fixture(n, mask = false) {
  const evaluationId = id(n),
    model = id(n + 1),
    deployment = id(n + 2);
  const model_ref = {
    project_id: projectId,
    model_version_id: model,
    deployment_id: deployment,
    framework: "ultralytics",
    framework_version: "8.4.1",
    sha256: hash(1),
    provenance: { token: "leaked" },
  };
  const samples = [0, 1].map((ordinal) => ({
    ordinal,
    task_id: id(n + 3 + ordinal),
    sha256: hash(1),
    label_sha256: hash(2),
    width: 16,
    height: 12,
    split: "val",
    size_bytes: 300,
    explicit_negative: ordinal ? false : null,
    truth: [mask ? maskTruth : truth],
  }));
  const profile = {
    implementation: mask ? "aap-ultralytics-instance-mask" : "aap-ultralytics-detection",
    schema: 1,
    revision: 1,
    ultralytics_version: "8.4.177",
    torch_version: "2.14+cu132",
    pillow_version: "12.2",
    effective_device: "cpu",
    source_digest: hash(6),
    profile_digest: hash(7),
    storage_identity: id(80),
    options: { nms: false, max_det: 100, imgsz: 640, save_dir: "leaked", api_key: "leaked" },
  };
  const spec = {
    schema: mask ? 2 : 1,
    evaluation_id: evaluationId,
    model_ref,
    dataset_id: id(90),
    snapshot_digest: hash(1),
    manifest_digest: hash(2),
    package_sha256: hash(3),
    benchmark_digest: hash(4),
    comparison_digest: hash(5),
    classes: ["人物", "车"],
    native_to_benchmark: [1, 0],
    role: "validation_selection",
    held_out_confirmed: false,
    confidence: 0.25,
    matching_iou: 0.5,
    nms_iou: 0.7,
    evaluator: { implementation: "greedy", revision: 1, command: "leaked" },
    preprocessing: { implementation: "png", signed_url: secret },
    profile,
    profile_digest: profile.profile_digest,
    samples,
    issued_at: 1797741296,
    expires_at: 1797827696,
  };
  const attempt = (ordinal, status) => ({
    id: id(n + 4 + ordinal),
    ordinal,
    generation: ordinal,
    status,
    heartbeat_at: now,
    started_at: now,
    completed_at: now,
    error_code: null,
    error_message: null,
    report: { sha256: hash(ordinal), size_bytes: 42, key: "leaked" },
  });
  const old = attempt(1, "failed"),
    current = attempt(2, "succeeded");
  const run = {
    id: evaluationId,
    project_id: projectId,
    name: `评估 ${n}`,
    model_version_id: model,
    deployment_id: deployment,
    dataset_id: spec.dataset_id,
    request_id: id(n + 7),
    status: current.status,
    spec_digest: hash(8),
    benchmark_digest: spec.benchmark_digest,
    comparison_digest: spec.comparison_digest,
    spec,
    current_attempt_id: current.id,
    async_job_id: id(n + 8),
    progress: { pending: 0, inflight: 0, succeeded: 2, failed: 0 },
    error_code: null,
    error_message: null,
    attempts: [old, current],
    created_at: now,
    completed_at: now,
    deletion_requested_at: null,
  };
  const evidence = samples.map(
    ({ ordinal, task_id, sha256, label_sha256, width, height, truth }) => {
      const prediction = mask
        ? { index: 0, class_index: 0, mask_sha256: hash(7), area_pixels: 44, rle: maskTruth.rle }
        : truth[0];
      const matches = [
        { prediction_index: 0, truth_index: 0, iou: 1, ...(mask ? { dice: 1 } : {}) },
      ];
      return {
        ordinal,
        task_id,
        sha256,
        label_sha256,
        width,
        height,
        truth,
        status: "succeeded",
        request_id: id(70 + ordinal),
        produced_attempt_id: ordinal ? current.id : old.id,
        evidence_digest: hash(1),
        binding_digest: hash(3),
        derived_sha256: hash(4),
        inference: { secret: "leaked" },
        preprocessing: { path: "leaked" },
        predictions: [
          { ...prediction, native_class_index: 1, score: 0.987654321 },
          { ...prediction, index: 1, native_class_index: 1, score: 0 },
        ],
        matching: {
          ...scores,
          matches,
          false_positive_indices: [],
          false_negative_indices: [],
          excluded_prediction_indices: [1],
          diagnostics: [],
        },
      };
    },
  );
  const aggregate = {
    ...scores,
    tp: 2,
    samples: 2,
    diagnostics: { confusion: 0, localization: 0 },
    confusion: [],
    per_class: [
      { ...scores, tp: 2, name: "人物", class_index: 0 },
      { ...emptyScores, name: "车", class_index: 1 },
    ],
  };
  if (mask)
    Object.assign(aggregate, {
      matched_mean_dice: 1,
      matched_mean_iou: 1,
      area_groups: ["small", "medium", "large"].map((group) => ({
        ...(group === "small" ? { ...scores, tp: 2 } : emptyScores),
        group,
      })),
    });
  const report = {
    schema: spec.schema,
    evaluation_id: evaluationId,
    attempt_id: current.id,
    spec_digest: run.spec_digest,
    benchmark_digest: run.benchmark_digest,
    comparison_digest: run.comparison_digest,
    model_ref,
    evaluator: spec.evaluator,
    status: "succeeded",
    complete: true,
    total_samples: 2,
    succeeded_samples: 2,
    failed_samples: 0,
    pending_samples: 0,
    aggregate,
    samples: evidence,
  };
  const detail = `${root}/${evaluationId}`;
  const path = `${detail}/attempts/${current.id}`;
  const page = {
    evaluation_id: evaluationId,
    attempt_id: current.id,
    report_sha256: current.report.sha256,
    spec_digest: run.spec_digest,
    ...list(evidence),
  };
  return { run, current, old, report, page, path, detail };
}

function list(items, next_cursor = null, total = items.length) {
  return { items, total, next_cursor, has_more: next_cursor !== null };
}

function item(page, key) {
  const row = page.items.find((it) => it.id === key);
  assert.ok(row, `缺少 ${key}`);
  return row;
}

function value(row, label) {
  const field = row.facts.find((it) => it.label === label);
  assert.ok(field, `缺少 ${label}`);
  return field.value;
}

function choice(page, label) {
  const found = page.choices.find((it) => it.label === label);
  assert.ok(found, `缺少 ${label}`);
  return found.link;
}

async function load(route, requests, after = null, grants = access, user = actor) {
  const calls = requests.entries();
  const result = await route.load(
    async (...args) => {
      assert.equal(args.length, 1);
      const next = calls.next();
      assert.ok(!next.done, `意外请求 ${args[0]}`);
      const [path, response, params = {}] = next.value[1];
      const url = new URL(args[0], "https://api.invalid");
      assert.equal(url.pathname, path);
      assert.deepEqual(Object.fromEntries(url.searchParams), params);
      return response;
    },
    after,
    user,
    grants,
  );
  assert.ok(calls.next().done);
  assert.doesNotMatch(JSON.stringify(result), /private\.invalid|leaked|\u001b/);
  return result;
}
const paging = { limit: "20", include_total: "true" };
const detailPage = (f) => load(evaluation(projectId, f.run.id), [[f.detail, f.run]]);
const readEvidence = (f) => [
  [f.detail, f.run],
  [`${f.path}/report`, f.report],
];
const readSamples = (f, overrides = {}) => [
  [f.detail, f.run],
  [`${f.path}/samples`, f.page, { ...paging, ...overrides }],
];

async function openReport(f) {
  const detail = await detailPage(f);
  return load(item(detail, f.current.id).link, readEvidence(f));
}

test("评估历史按服务端分页，冻结资格不探测部署，数据、作业、谱系和任务均按所属范围跳转", async () => {
  const f = fixture(10);
  const route = evaluations(projectId);
  const first = await load(route, [[root, list([f.run], cursor, 22), paging]], null, access, {
    ...actor,
    role: "super_admin",
  });
  assert.equal(first.nextCursor, cursor);
  assert.equal(first.total, 22);
  const row = item(first, f.run.id);
  assert.equal(row.values.progress, "2 / 2");
  assert.equal(value(row, "失败"), "0");
  assert.equal(value(row, "创建时间"), now);
  assert.deepEqual(row.link, { kind: "evaluation", projectId, id: f.run.id });
  const last = await load(
    route,
    [[root, list([], null, null), { ...paging, cursor }]],
    first.nextCursor,
  );
  assert.equal(last.total, null);
  assert.equal(last.nextCursor, null);
  const detail = await detailPage(f);
  assert.equal(value(item(detail, "qualification"), "NMS"), "否");
  assert.equal(value(item(detail, "qualification"), "每图预测上限"), "100");
  assert.equal(value(item(detail, "qualification"), "Ultralytics"), "8.4.177");
  assert.match(value(item(detail, "qualification"), "口径"), /不代表当前/);
  assert.equal(value(item(detail, "spec"), "已确认独立测试"), "否");
  assert.deepEqual(item(detail, "version").link, {
    kind: "version",
    projectId,
    id: f.run.dataset_id,
  });
  assert.deepEqual(item(detail, "trained").link, {
    kind: "trained",
    projectId,
    id: f.run.model_version_id,
  });
  assert.deepEqual(item(detail, "lineage").link, {
    kind: "lineage",
    nodeKind: "evaluation",
    projectId,
    id: f.run.id,
  });
  assert.deepEqual(item(detail, "job").link, { kind: "job", id: f.run.async_job_id });
  const members = item(detail, "members").link;
  const frozen = await load(members, [[f.detail, f.run]]);
  assert.equal(item(frozen, "0").values.negative, "—");
  assert.equal(item(frozen, "1").values.negative, "否");
  assert.deepEqual(item(frozen, "1").link, {
    kind: "task",
    projectId,
    taskId: f.run.spec.samples[1].task_id,
  });
  const restricted = await load(members, [[f.detail, f.run]], null, {
    ...access,
    capabilities: ["project.manage"],
  });
  assert.equal(item(restricted, "0").link, undefined);
});

test("作业只定位载荷中的历史评估尝试，找不到对应记录时不跳到当前尝试", async () => {
  const f = fixture(10);
  const jobId = id(50);
  const receipt = await jobDetail(async (...args) => {
    assert.deepEqual(args, [`/async-jobs/${jobId}`]);
    return {
      id: jobId,
      project_id: projectId,
      kind: "sample_evaluation",
      status: "failed",
      created_at: now,
      progress_pct: 0,
      payload: { evaluation_id: f.run.id, attempt_id: f.old.id },
      result: { attempt_id: f.current.id },
    };
  }, asyncRef(jobId));
  const selected = await load(receipt.target, [[f.detail, f.run]]);
  assert.deepEqual(
    selected.items.map((r) => r.id),
    [f.old.id],
  );
  assert.equal(value(selected.items[0], "当前尝试"), "否");
  assert.equal(value(selected.items[0], "状态"), "失败");
  await assert.rejects(
    load(selected.items[0].link, [
      [f.detail, f.run],
      [`${f.detail}/attempts/${f.old.id}/report`, f.report],
    ]),
    /身份不符/,
  );
  await assert.rejects(
    load(receipt.target, [[f.detail, { ...f.run, attempts: [f.current] }]]),
    /尝试/,
  );
  await assert.rejects(
    load(receipt.target, [[f.detail, { ...f.run, project_id: id(51) }]]),
    /项目/,
  );
});

test("历史尝试不借用当前报告，失败与未完成成员保留且没有整体指标", async () => {
  const f = fixture(10);
  const detail = await detailPage(f);
  const path = `${f.detail}/attempts/${f.old.id}`;
  const samples = f.report.samples.map(
    ({ ordinal, task_id, sha256, label_sha256, width, height, truth, request_id }) => ({
      ordinal,
      task_id,
      sha256,
      label_sha256,
      width,
      height,
      truth,
      request_id,
      status: ordinal ? "pending" : "failed",
      ...(ordinal ? {} : { error_code: "failed_read", error_message: `无法读取 ${secret}` }),
    }),
  );
  const report = {
    ...f.report,
    attempt_id: f.old.id,
    status: "failed",
    complete: false,
    succeeded_samples: 0,
    pending_samples: 1,
    failed_samples: 1,
    aggregate: null,
    samples,
  };
  const selected = item(detail, f.old.id).link;
  const reads = [
    [f.detail, f.run],
    [`${path}/report`, report],
  ];
  const historical = await load(selected, reads);
  assert.match(historical.summary, /不完整/);
  assert.equal(value(item(historical, "report"), "当前尝试"), "否");
  assert.ok(!historical.items.some((r) => r.id === "overall"));
  const page = {
    ...f.page,
    attempt_id: f.old.id,
    report_sha256: f.old.report.sha256,
    items: samples,
  };
  const evidence = await load(item(historical, "gallery").link, [
    [f.detail, f.run],
    [`${path}/samples`, page, paging],
  ]);
  assert.equal(item(evidence, "0").values.status, "失败");
  assert.match(value(item(evidence, "0"), "原因"), /无法读取/);
  assert.equal(item(evidence, "1").values.status, "未完成");
  await assert.rejects(
    load(selected, [
      [f.detail, f.run],
      [`${path}/report`, { ...report, aggregate: f.report.aggregate }],
    ]),
    /完整性/,
  );
  await assert.rejects(
    load(selected, [
      [f.detail, f.run],
      [`${path}/report`, f.report],
    ]),
    /报告身份/,
  );
  f.run.deletion_requested_at = now;
  await assert.rejects(load(selected, [[f.detail, f.run]]), /删除/);
  assert.equal(item(await detailPage(f), f.old.id).link, undefined);
});

test("置信度范围、类别零和误差跨页保持；清空单项不放宽其他筛选", async () => {
  const f = fixture(10);
  const report = await openReport(f);
  assert.equal(value(item(report, "class:1"), "精确率"), "不可用");
  assert.equal(value(item(report, "overall"), "FP"), "0");
  const gallery = item(report, "gallery").link;
  const page = await load(gallery, readSamples(f));
  const byClass = choice(page, "类别 #0 人物");
  const selected = await load(byClass, readSamples(f, { class_index: "0" }));
  const byError = choice(selected, "漏检 FN");
  for (const input of ["1,0", "-1,0", "1.1,", "0.2,NaN", "0,0,1", ","])
    assert.throws(() => byError.search.apply(input));
  const range = byError.search.apply("0，0.99");
  const filters = {
    class_index: "0",
    error: "false_negative",
    confidence_min: "0",
    confidence_max: "0.99",
  };
  const next = await load(
    range,
    readSamples({ ...f, page: { ...f.page, ...list([f.report.samples[0]], cursor, 2) } }, filters),
  );
  assert.match(next.summary, /漏检忽略置信度/);
  const last = await load(
    range,
    readSamples(
      { ...f, page: { ...f.page, ...list([f.report.samples[1]], null, 2) } },
      { ...filters, cursor },
    ),
    next.nextCursor,
  );
  assert.equal(last.items[0].values.ordinal, 1);
  await load(
    range.search.apply(",0"),
    readSamples(f, { class_index: "0", error: "false_negative", confidence_max: "0" }),
  );
  await load(range.search.apply(""), readSamples(f, { class_index: "0", error: "false_negative" }));
  await load(
    choice(last, "全部误差类型"),
    readSamples(f, { class_index: "0", confidence_min: "0", confidence_max: "0.99" }),
  );
  await load(choice(last, "清空全部筛选"), readSamples(f));
});

test("保留数值精度、证据来源和排除项，不误作 FP，不读取原图、掩码或签名链接", async () => {
  for (const mask of [false, true]) {
    const f = fixture(10, mask);
    const report = await openReport(f);
    const page = await load(item(report, "gallery").link, readSamples(f));
    const sample = item(page, "0");
    assert.equal(value(sample, "证据产生尝试ID"), f.old.id);
    assert.equal(value(sample, "排除预测序号"), "1");
    const evidence = await load(sample.link, readEvidence(f));
    assert.equal(value(item(evidence, "prediction:0"), "置信度"), "0.987654321");
    assert.equal(value(item(evidence, "prediction:1"), "置信度"), "0");
    assert.match(value(item(evidence, "prediction:1"), "匹配"), /排除/);
    assert.deepEqual(item(evidence, "task").link, {
      kind: "task",
      projectId,
      taskId: f.report.samples[0].task_id,
    });
    if (mask) {
      assert.equal(value(item(report, "overall"), "匹配掩码平均 Dice"), "1");
      assert.equal(value(item(report, "area:large"), "F1"), "不可用");
      assert.equal(value(item(evidence, "truth:0"), "面积像素"), "44");
      assert.equal(value(item(evidence, "prediction:0"), "Dice"), "1");
    } else assert.equal(value(item(evidence, "truth:0"), "归一化 xyxy"), "0, 0.123456789, 0.9, 1");
  }
});

function candidate(f) {
  const { run, report } = f;
  return {
    evaluation_id: run.id,
    name: run.name,
    status: run.status,
    attempt_id: run.current_attempt_id,
    model_ref: run.spec.model_ref,
    spec_digest: run.spec_digest,
    comparison_digest: run.comparison_digest,
    aggregate: report.aggregate,
  };
}

test("比较固定两侧当前尝试，采用服务端差值并按右侧原始序号查看重复内容", async () => {
  const a = fixture(10),
    b = fixture(30);
  const select = item(await detailPage(a), "compare").link;
  const candidates = await load(
    select,
    [[root, list([a.run, b.run]), { ...paging, cursor }]],
    cursor,
  );
  assert.equal(item(candidates, a.run.id).link, undefined);
  const comparison = item(candidates, b.run.id).link;
  const result = {
    compatible: true,
    reasons: [],
    candidates: [candidate(a), candidate(b)],
    delta_right_minus_left: { tp: 0, fp: 0, fn: 0, precision: -0.123456789, recall: null, f1: 0 },
    sample_pairs: [
      { left_ordinal: 0, right_ordinal: 1 },
      { left_ordinal: 1, right_ordinal: 0 },
    ],
  };
  const reads = (response) => [
    [a.detail, a.run],
    [b.detail, b.run],
    [`${root}/compare`, response, { left_id: a.run.id, right_id: b.run.id }],
  ];
  const compared = await load(comparison, reads(result));
  assert.equal(value(item(compared, "precision"), "右减左"), "-0.123456789");
  assert.equal(value(item(compared, "recall"), "右减左"), "不可用");
  assert.equal(value(item(compared, "fp"), "右减左"), "0");
  const match = await load(item(compared, "pair:0").link, readEvidence(b));
  assert.equal(value(item(match, "sample"), "原始序号"), "1");
  const ineligible = await load(
    comparison,
    reads({
      ...result,
      compatible: false,
      reasons: ["基准不同 token=leaked"],
      sample_pairs: [],
      delta_right_minus_left: null,
    }),
  );
  assert.match(item(ineligible, "incompatible").values.summary, /基准不同/);
  assert.ok(!item(ineligible, "tp").facts.some((it) => it.label === "右减左"));
  await assert.rejects(
    load(
      comparison,
      reads({ ...result, candidates: [candidate(a), { ...candidate(b), attempt_id: b.old.id }] }),
    ),
    /比较候选/,
  );
  await assert.rejects(
    load(comparison, [[a.detail, { ...a.run, current_attempt_id: a.old.id }]]),
    /尝试已变化/,
  );
});

test("所有深层页面均重验管理权限，拒绝外项目、错绑尝试、摘要和序号，403 不重试", async () => {
  const f = fixture(10);
  const listRoute = evaluations(projectId),
    route = evaluation(projectId, f.run.id);
  assert.throws(() => evaluation(projectId, "../invalid"));
  assert.throws(() => evaluations("../invalid"));
  const detail = await detailPage(f);
  const report = item(detail, f.current.id).link;
  const gallery = item(await load(report, readEvidence(f)), "gallery").link;
  const sample = item(await load(gallery, readSamples(f)), "1").link;
  const select = item(detail, "compare").link;
  const b = fixture(30);
  const comparison = item(await load(select, [[root, list([b.run]), paging]]), b.run.id).link;
  for (const page of [
    listRoute,
    route,
    report,
    gallery,
    sample,
    select,
    comparison,
    item(detail, "members").link,
  ]) {
    for (const [user, grant] of [
      [actor, undefined],
      [actor, { ...access, projectId: id(55) }],
      [actor, { ...access, isManager: false }],
      [actor, { ...access, capabilities: ["task.read"] }],
      [{ ...actor, role: "employee" }, access],
    ]) {
      await assert.rejects(
        page.load(() => assert.fail("无权限时不得发请求"), null, user, grant),
        { status: 403 },
      );
    }
  }
  await assert.rejects(
    load(listRoute, [[root, list([{ ...f.run, project_id: id(22) }]), paging]]),
    /项目/,
  );
  await assert.rejects(load(route, [[f.detail, b.run]]), /已变化/);
  await assert.rejects(
    load(route, [
      [f.detail, { ...f.run, spec: { ...f.run.spec, model_ref: b.run.spec.model_ref } }],
    ]),
    /模型/,
  );
  await assert.rejects(
    load(report, [[f.detail, { ...f.run, attempts: [f.old], current_attempt_id: f.old.id }]]),
    /尝试/,
  );
  for (const patch of [
    { attempt_id: f.old.id },
    { spec_digest: hash(9) },
    { report_sha256: hash(9) },
    { items: [{ ...f.page.items[0], task_id: id(90) }] },
    { items: [f.page.items[0], f.page.items[0]] },
  ]) {
    await assert.rejects(
      load(gallery, readSamples({ ...f, page: { ...f.page, ...patch } })),
      /身份|序号/,
    );
  }
  const denied = Object.assign(new Error("不允许读取"), { status: 403 });
  let calls = 0;
  await assert.rejects(
    gallery.load(
      async (path) => {
        calls++;
        if (path === f.detail) return f.run;
        throw denied;
      },
      null,
      actor,
      access,
    ),
    (error) => error === denied,
  );
  assert.equal(calls, 2);
});
