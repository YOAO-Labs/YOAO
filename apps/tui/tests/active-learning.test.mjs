import assert from "node:assert/strict";
import { test } from "node:test";
import { activeLearning, round } from "../src/features/active-learning.ts";
import { asyncRef, jobDetail } from "../src/features/jobs.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = (n) => n.toString(16).padStart(64, "0");
const projectId = id(1);
const actor = { id: id(2), role: "project_admin", edition: "team" };
const access = {
  projectId,
  isManager: true,
  isPersonal: false,
  capabilities: ["project.manage", "task.read"],
};
const root = `/projects/${projectId}`;
const base = `${root}/active-learning-rounds`;
const path = `${base}/${id(3)}`;
const timestamp = "2026-11-08T03:15:11.234567Z";
const cursor = "游标+/=&#?";
const secret = "https://private.invalid/file?signature=credential-value";
const hidden = "credential-value";
const samples = ["random_control", "active"].map((arm, i) => ({
  ordinal: i,
  task_id: id(10 + i),
  arm,
  group_task_ids: i ? [id(11), id(12)] : [id(10)],
  sha256: digest(10 + i),
  derived_sha256: digest(20 + i),
  width: 640,
  height: 480,
  size_bytes: 555,
  scene_id: null,
}));
const attempt = {
  id: id(5),
  ordinal: 2,
  status: "succeeded",
  has_report: true,
  heartbeat_at: timestamp,
  started_at: timestamp,
  completed_at: timestamp,
  error_code: null,
  error_message: null,
};
const previous = {
  ...attempt,
  id: id(4),
  ordinal: 1,
  status: "lost",
  has_report: false,
  error_code: "execution_lost",
  error_message: `失联 token=${hidden}`,
};
const data = {
  id: id(3),
  project_id: projectId,
  name: `人体实例 ${secret}`,
  status: "succeeded",
  current_attempt_id: attempt.id,
  async_job_id: id(6),
  accepted_tasks: 1,
  inference_dispatches: 2,
  attempts: [attempt, previous],
  error_code: null,
  error_message: null,
  created_at: timestamp,
  completed_at: timestamp,
  spec_digest: digest(1),
  spec: {
    round_id: id(3),
    schema: 2,
    task: "segment",
    pool_size: 4,
    candidate_count: 2,
    batch_size: 1,
    exclusion_reference_count: 2,
    seed: 0,
    confidence: 0.1,
    nms_iou: 0.7,
    max_inference_dispatches: 16,
    max_review_tasks: 2,
    issued_at: 1731000000,
    expires_at: 1731086400,
    profile_digest: digest(2),
    preview_digest: digest(3),
    profile: { url: secret, token: hidden },
    samples,
    omitted: [
      { task_id: id(12), reason: "duplicate_or_scene", representative_task_id: id(11) },
      { task_id: id(13), reason: "historical_membership", identities: [hidden] },
    ],
    model_ref: {
      project_id: projectId,
      framework: "ultralytics",
      framework_version: "8.3",
      task: "segmentation",
      sha256: digest(4),
      model_version_id: id(7),
      deployment_id: id(8),
      registry_id: id(9),
      provenance: {
        run_id: id(14),
        attempt_id: id(15),
        dataset_id: id(16),
        runtime: { password: hidden },
      },
    },
  },
};
const scope = { round_id: data.id, spec_digest: data.spec_digest };
const noSignal = {
  priority: null,
  low_confidence: null,
  ambiguity: null,
  detections: 0,
  possible_truncation: false,
  minimum_instance_pixels: null,
  total_instance_pixels_including_overlap: 0,
  overlap_run_visits: 0,
};
const signal = {
  ...noSignal,
  priority: 0.7123456789,
  low_confidence: 0.7123456789,
  ambiguity: 0,
  detections: 1,
  minimum_instance_pixels: 123,
  total_instance_pixels_including_overlap: 123,
};
const ranking = samples
  .map((s, i) => ({
    ordinal: i,
    task_id: s.task_id,
    arm: s.arm,
    rank: 1,
    recommended: true,
    reason: i ? "random_exploration" : "random_control",
    features: i ? signal : noSignal,
    evidence_digest: digest(30 + i),
  }))
  .reverse();
const report = {
  ...scope,
  attempt_id: attempt.id,
  report_digest: digest(5),
  ranking,
  missing_signal_count: 1,
  inference_dispatches: 2,
  max_review_tasks: 2,
};
const reportPath = `${path}/attempts/${attempt.id}/report`;
const candidateData = samples.map((s, i) => ({
  ordinal: i,
  task_id: s.task_id,
  status: "succeeded",
  disposition: i ? "accepted" : null,
  decision_id: i ? id(17) : null,
  error_code: null,
  has_image: true,
  evidence: {
    ...s,
    produced_attempt_id: previous.id,
    features: i ? signal : noSignal,
    evidence_digest: digest(30 + i),
    inference: { key: hidden },
    predictions: i
      ? [
          {
            index: 0,
            native_class_index: 5,
            class_index: 5,
            area_pixels: 123,
            score: 0.2876543211,
            mask_sha256: digest(6),
            rle: { size: [480, 640], counts: [132357, 123, 174720] },
          },
        ]
      : [],
  },
}));
const decision = {
  id: id(17),
  request_id: id(18),
  action: "accept",
  created_at: timestamp,
  accepted_batch_id: id(19),
  snapshot_digest: digest(7),
  snapshot: {
    ...scope,
    attempt_id: attempt.id,
    report_digest: report.report_digest,
    ordinals: [1],
    tasks: [samples[1]],
    batch: { id: id(19), name: "人工复核", display_id: "B-21" },
    source_snapshots: [{ source_key: hidden }],
    current_exclusions: {
      identities: [hidden],
      references: [
        { kind: "dataset", id: id(16), digest: digest(8) },
        { kind: "evaluation", id: id(20), digest: digest(9) },
      ],
    },
  },
};
const metrics = { tp: 4, fp: 1, fn: 0, precision: 0.8, recall: 1, f1: 0.8888888888888888 };
const feedback = {
  id: id(21),
  request_id: id(22),
  created_at: timestamp,
  snapshot_digest: digest(10),
  snapshot: {
    ...scope,
    observed_at: timestamp,
    limitations: ["已记录会话不证明完整工时", secret],
    efficiency_claim: false,
    arms: ["active", "random_control"].map((arm, i) => ({
      arm,
      accepted_tasks: i ? 0 : 1,
      planned_tasks: 1,
      reviewed_tasks: i ? 0 : 1,
      reviewer_rejection_count: 0,
      correction_count: null,
      tasks: i
        ? []
        : [
            {
              task_id: id(11),
              status: "completed",
              reviewed: true,
              reviewed_at: timestamp,
              annotation_count: 0,
              annotations: [{ debug: hidden }],
            },
          ],
      effort: {
        qualified_event_count: 0,
        ignored_event_count: 0,
        annotate: { recorded_ms: null, coverage: "unknown" },
        review: { recorded_ms: 0, coverage: "partial" },
      },
    })),
    evaluations: {
      comparable: true,
      reasons: [],
      delta_second_minus_first: {
        tp: 0,
        fp: -1,
        fn: 0,
        recall: null,
        precision: 0.0123456789,
        f1: 0,
      },
      references: [0, 1].map((i) => ({
        evaluation_id: id(23 + i),
        attempt_id: id(25 + i),
        name: `评估${i + 1}`,
        status: "succeeded",
        complete: true,
        role: "held_out",
        report_sha256: digest(50 + i),
        model_ref: { project_id: projectId, credentials: hidden },
        aggregate: metrics,
      })),
    },
  },
};

function page(items, total = items.length, next_cursor = null) {
  return { items, total, next_cursor, has_more: next_cursor !== null };
}
function list(path, response, after = null, params = {}) {
  return [
    path,
    response,
    { limit: "20", include_total: "true", ...(after ? { cursor: after } : {}), ...params },
  ];
}
async function load(route, calls, after = null, who = actor, grants = access) {
  let index = 0;
  const result = await route.load(
    async (...args) => {
      assert.equal(args.length, 1, "reads must not include request bodies");
      const url = new URL(args[0], "https://server.invalid");
      assert.ok(index < calls.length, `unexpected request ${url.pathname}`);
      const [expected, response, query = {}] = calls[index++];
      assert.equal(url.pathname, expected);
      assert.deepEqual(Object.fromEntries(url.searchParams), query);
      if (response instanceof Error) throw response;
      return response;
    },
    after,
    who,
    grants,
  );
  assert.equal(index, calls.length);
  assert.doesNotMatch(JSON.stringify(result), /credential-value|private\.invalid|132357|174720/);
  return result;
}
function row(view, id) {
  const found = view.items.find((item) => item.id === id);
  assert.ok(found, `missing row ${id}`);
  return found;
}
function value(item, label, group) {
  const f = item.facts.find((fact) => fact.label === label && (!group || fact.group === group));
  assert.ok(f, `missing ${group ?? ""} ${label}`);
  return f.value;
}
const pick = (view, label) => view.choices.find((choice) => choice.label === label).link;
const rootRoute = activeLearning(projectId);
const detailRoute = round(projectId, data.id);
const detail = (response = data) => load(detailRoute, [[path, response]]);
const fromRound = async (key) => row(await detail(), key).link;

test("轮次按规范任务筛选并保留游标，拒绝串项目、串轮次、串筛选", async () => {
  const all = await load(rootRoute, [list(base, page([data], 14, cursor))]);
  assert.equal(all.nextCursor, cursor);
  assert.equal(all.total, 14);
  assert.deepEqual(all.items[0].link, { kind: "round", id: data.id, projectId });
  assert.equal(value(all.items[0], "随机种子"), "0");
  const segment = pick(all, "实例分割");
  const next = await load(
    segment,
    [list(base, page([data], null), cursor, { task: "segment" })],
    cursor,
  );
  assert.equal(next.total, null);
  assert.equal(next.items[0].values.task, "实例分割");
  const detection = pick(next, "目标检测");
  await assert.rejects(
    load(detection, [list(base, page([data]), null, { task: "detect" })]),
    /任务筛选/,
  );
  const empty = await load(pick(next, "全部选样轮次"), [list(base, page([]))]);
  assert.equal(empty.total, 0);
  assert.match(empty.empty, /暂无选样轮次/);
  for (const bad of [
    { ...data, project_id: id(99) },
    { ...data, id: id(99) },
    { ...data, spec: { ...data.spec, round_id: id(99) } },
    { ...data, spec: { ...data.spec, model_ref: { ...data.spec.model_ref, project_id: id(99) } } },
  ]) {
    await assert.rejects(detail(bad), /轮次或固定模型/);
  }
  await assert.rejects(detail({ ...data, spec: { ...data.spec, schema: 1 } }), /规格/);
  await assert.rejects(load(rootRoute, [list(base, page([], 0, cursor), cursor)], cursor), /格式/);
  assert.throws(() => round(projectId, "../other"), /ID/);
  assert.throws(() => activeLearning("../other"), /ID/);
});

test("候选池只表明初筛，不把去重或排除成员当作已核验", async () => {
  const all = await load(rootRoute, [list(base, page([]))]);
  const pool = pick(all, "未标注候选池");
  const sample = {
    task_id: id(30),
    display_id: "T-30",
    file_name: `图片.png ${secret}`,
    dataset_item_id: id(31),
    scene_id: null,
    token: hidden,
  };
  const view = await load(
    pool,
    [list(`${base}/pool`, page([sample], 48), cursor, { limit: "32" })],
    cursor,
  );
  assert.equal(view.total, 48);
  assert.match(view.summary, /初筛/);
  assert.match(value(view.items[0], "冻结前核验"), /训练、验证和独立测试/);
  assert.deepEqual(view.items[0].link, { kind: "task", taskId: id(30), projectId });
  const exclusions = await load(await fromRound("omitted"), [[path, data]]);
  assert.equal(value(row(exclusions, id(12)), "代表任务ID"), id(11));
  assert.equal(value(row(exclusions, id(13)), "原因"), "命中历史成员");
  assert.deepEqual(row(exclusions, id(13)).link, { kind: "task", taskId: id(13), projectId });
});

test("模型初筛、就绪部署与本轮资格分开，远端地址和试用内容不展示", async () => {
  const all = await load(rootRoute, [list(base, page([]))]);
  const models = pick(all, "候选模型与部署");
  const model = {
    project_id: projectId,
    id: id(7),
    name: "车辆",
    task: "detect",
    framework: "ultralytics",
    framework_version: "8.3",
    archived: false,
    artifact: { key: hidden },
  };
  const other = { ...model, id: id(40), framework: "libreyolo" };
  const modelPath = `${root}/trained-models`;
  const view = await load(
    models,
    [list(modelPath, page([model, other]), cursor, { archive: "exclude" })],
    cursor,
  );
  assert.equal(row(view, model.id).values.status, "待核验");
  assert.equal(row(view, other.id).values.status, "框架不支持");
  const deployed = {
    model_version_id: model.id,
    id: id(8),
    registry_id: id(9),
    status: "ready",
    trial: { sample_url: secret },
    checked_at: null,
    created_at: timestamp,
  };
  const route = row(view, model.id).link;
  const url = `${modelPath}/${model.id}`;
  const listView = await load(route, [
    [url, { model, deployments: [deployed, { ...deployed, id: id(42), status: "retired" }] }],
    [
      `${root}/ml-backends`,
      [
        {
          id: id(9),
          name: "服务甲",
          url: secret,
          extra_params: { key: hidden },
          project_id: projectId,
        },
      ],
    ],
  ]);
  assert.deepEqual(row(listView, "model").link, { kind: "trained", projectId, id: model.id });
  assert.equal(value(row(listView, "model"), "就绪部署数"), "1");
  assert.equal(value(row(listView, id(8)), "推理服务"), "服务甲");
  assert.deepEqual(row(listView, id(8)).link, {
    kind: "lineage",
    nodeKind: "deployment",
    projectId,
    id: id(8),
  });
  await assert.rejects(
    load(route, [[url, { model, deployments: [{ ...deployed, model_version_id: id(99) }] }]]),
    /部署与候选模型/,
  );
});

test("作业定位历史选样尝试，缺少报告或不在最近记录时不借用当前尝试", async () => {
  const jobId = id(50);
  const receipt = await jobDetail(async (...args) => {
    assert.deepEqual(args, [`/async-jobs/${jobId}`]);
    return {
      id: jobId,
      kind: "active_learning_round",
      project_id: projectId,
      status: "failed",
      created_at: timestamp,
      progress_pct: 0,
      payload: { round_id: data.id, attempt_id: previous.id },
      result: { attempt_id: attempt.id },
    };
  }, asyncRef(jobId));
  const selected = await load(receipt.target, [[path, data]]);
  assert.deepEqual(
    selected.items.map((r) => r.id),
    [previous.id],
  );
  assert.equal(value(selected.items[0], "当前尝试"), "否");
  assert.equal(value(selected.items[0], "状态"), "执行失联");
  assert.equal(selected.items[0].link, undefined);
  const withReport = { ...data, attempts: [attempt, { ...previous, has_report: true }] };
  const available = await load(receipt.target, [[path, withReport]]);
  const results = await load(available.items[0].link, [
    [path, withReport],
    [`${path}/attempts/${previous.id}/report`, { ...report, attempt_id: previous.id }],
  ]);
  assert.equal(value(results.items[0], "执行尝试ID"), previous.id);
  await assert.rejects(
    load(receipt.target, [[path, { ...data, attempts: [attempt] }]]),
    /最近记录/,
  );
  await assert.rejects(load(receipt.target, [], null, { ...actor, role: "employee" }), {
    status: 403,
  });
});

test("固定来源均有项目链接；报告绑定执行尝试，不用当前尝试替换已选记录", async () => {
  const view = await detail();
  for (const [key, kind, n] of [
    ["model", "trained", 7],
    ["run", "run", 14],
    ["version", "version", 16],
  ])
    assert.deepEqual(row(view, key).link, { kind, projectId, id: id(n) });
  assert.deepEqual(row(view, "job").link, { kind: "job", id: id(6) });
  assert.equal(row(view, previous.id).link, undefined);
  assert.equal(value(row(view, previous.id), "当前尝试"), "否");
  assert.equal(value(row(view, attempt.id), "最近心跳"), timestamp);
  const selected = row(view, attempt.id).link;
  const results = await load(selected, [
    [path, { ...data, current_attempt_id: previous.id }],
    [reportPath, report],
  ]);
  assert.equal(results.items[0].values.ordinal, 1);
  assert.equal(value(results.items[0], "选样原因"), "随机探索");
  assert.equal(value(results.items[0], "优先级"), "0.7123456789");
  assert.equal(value(results.items[1], "优先级"), "未知");
  assert.equal(value(results.items[1], "输出可能截断"), "否");
  assert.deepEqual(results.items[1].link, { kind: "task", projectId, taskId: id(10) });
  await assert.rejects(load(selected, [[path, { ...data, attempts: [previous] }]]), /尝试/);
  await assert.rejects(
    load(selected, [[path, { ...data, spec_digest: digest(55) }]]),
    /规格已变化/,
  );
  for (const bad of [
    { attempt_id: previous.id },
    { round_id: id(99) },
    { spec_digest: digest(55) },
    { ranking: [ranking[0], ranking[0]] },
  ]) {
    await assert.rejects(
      load(selected, [
        [path, data],
        [reportPath, { ...report, ...bad }],
      ]),
      /不符/,
    );
  }
});

test("候选按原始序号关联计划，不混淆评分、采纳和标注，保留零信号与证据来源尝试", async () => {
  const route = await fromRound("candidates");
  const calls = (items, rankingReport = report) => [
    [path, data],
    [`${path}/candidates`, { items }],
    [reportPath, rankingReport],
  ];
  const view = await load(route, calls(candidateData));
  const first = row(view, id(10));
  assert.equal(value(first, "候选序号"), "0");
  assert.equal(value(first, "选样原因"), "随机对照");
  assert.equal(value(first, "实例数"), "0");
  assert.equal(first.values.decision, "未决策");
  const next = row(view, id(11));
  assert.equal(value(next, "产生证据的尝试ID"), previous.id);
  assert.equal(value(next, "选样原因"), "随机探索");
  assert.equal(next.values.decision, "已接纳");
  assert.equal(value(next, "决策ID"), decision.id);
  assert.match(JSON.stringify(next.facts), /0\.2876543211/);
  assert.match(JSON.stringify(next.facts), new RegExp(digest(6)));
  assert.doesNotMatch(JSON.stringify(view), /已标注|已完成标注/);
  await assert.rejects(
    load(route, calls([{ ...candidateData[0], task_id: id(11) }, candidateData[1]])),
    /候选序号/,
  );
  const stale = {
    ...candidateData[0],
    evidence: { ...candidateData[0].evidence, evidence_digest: digest(55) },
  };
  await assert.rejects(load(route, calls([stale, candidateData[1]])), /证据/);
});

test("未完轮次只读候选，不读取不存在的报告；检测框与实例证据分开", async () => {
  const r = {
    ...data,
    status: "running",
    accepted_tasks: 0,
    attempts: [{ ...attempt, has_report: false, status: "running" }],
    spec: {
      ...data.spec,
      schema: 1,
      task: undefined,
      model_ref: { ...data.spec.model_ref, task: "detection" },
    },
  };
  const view = await detail(r);
  const route = row(view, "candidates").link;
  const rows = [
    { ...candidateData[0], status: "pending", has_image: false, evidence: null },
    {
      ...candidateData[1],
      disposition: null,
      decision_id: null,
      evidence: {
        ...candidateData[1].evidence,
        predictions: [
          { index: 0, class_index: 2, native_class_index: 2, score: 0.3, xyxy: [0, 1.25, 2.5, 3] },
        ],
      },
    },
  ];
  const evidence = await load(route, [
    [path, r],
    [`${path}/candidates`, { items: rows }],
  ]);
  assert.equal(value(evidence.items[0], "有冻结图片"), "否");
  assert.equal(evidence.items[0].values.offer, "暂无报告");
  assert.match(JSON.stringify(evidence.items[1].facts), /0, 1\.25, 2\.5, 3/);
  await assert.rejects(
    load(route, [
      [path, r],
      [`${path}/candidates`, { items: candidateData }],
    ]),
    /任务不符/,
  );
});

test("决策详情重取原页，分开当前批次、已删除批次、拒绝任务及排除依据", async () => {
  const route = await fromRound("decisions");
  const rejected = {
    ...decision,
    id: id(31),
    action: "reject",
    accepted_batch_id: null,
    snapshot: {
      ...decision.snapshot,
      batch: null,
      ordinals: [0],
      tasks: [samples[0]],
      current_exclusions: null,
    },
  };
  const historyCalls = (items) => [
    [path, data],
    list(`${path}/decisions`, page(items, null), cursor),
  ];
  const view = await load(route, historyCalls([decision, rejected]), cursor);
  const selected = row(view, decision.id).link;
  const result = await load(selected, historyCalls([decision]));
  assert.deepEqual(row(result, "batch").link, { kind: "batch", projectId, batchId: id(19) });
  assert.deepEqual(row(result, id(11)).link, { kind: "task", projectId, taskId: id(11) });
  assert.deepEqual(row(result, `dataset:${id(16)}`).link, {
    kind: "version",
    projectId,
    id: id(16),
  });
  assert.deepEqual(row(result, `evaluation:${id(20)}`).link, {
    kind: "evaluation",
    projectId,
    id: id(20),
  });
  const deleted = await load(selected, historyCalls([{ ...decision, accepted_batch_id: null }]));
  assert.equal(row(deleted, "batch").link, undefined);
  assert.match(row(deleted, "batch").values.name, /已删除/);
  const denied = await load(row(view, rejected.id).link, historyCalls([rejected]));
  assert.equal(
    denied.items.some((item) => item.link?.kind === "batch"),
    false,
  );
  assert.equal(row(denied, id(10)).link.taskId, id(10));
  await assert.rejects(load(selected, historyCalls([rejected])), /移出本页/);
  for (const bad of [
    { ...decision, accepted_batch_id: id(99) },
    { ...decision, snapshot: { ...decision.snapshot, round_id: id(99) } },
    { ...decision, snapshot: { ...decision.snapshot, ordinals: [0] } },
  ]) {
    await assert.rejects(load(route, historyCalls([bad]), cursor), /不符/);
  }
});

test("反馈按观察时间展示审核、未知纠正数、部分工时和原始指标，链接准确任务和后续评估", async () => {
  const route = await fromRound("feedback");
  const historyCalls = (item) => [[path, data], list(`${path}/feedback`, page([item], 3, cursor))];
  const view = await load(route, historyCalls(feedback));
  assert.equal(view.nextCursor, cursor);
  assert.equal(view.total, 3);
  const record = view.items[0];
  assert.equal(value(record, "观察时间"), timestamp);
  assert.equal(value(record, "已审核任务数", "随机对照"), "0");
  assert.equal(value(record, "纠正次数", "主动建议"), "未知");
  assert.equal(value(record, "记录审核时间", "主动建议"), "0 ms（部分记录）");
  assert.match(value(record, "记录标注时间", "主动建议"), /未知/);
  assert.equal(value(record, "精确率"), "0.0123456789");
  assert.equal(value(record, "F1"), "0");
  assert.equal(value(record, "召回率"), "未知");
  const details = await load(record.link, historyCalls(feedback));
  assert.equal(value(row(details, id(11)), "是否已审核"), "是");
  assert.equal(value(row(details, id(11)), "标注数"), "0");
  assert.deepEqual(row(details, id(11)).link, { kind: "task", projectId, taskId: id(11) });
  const ref = row(details, "evaluation:1");
  assert.deepEqual(ref.link, { kind: "evaluation", projectId, id: id(24) });
  assert.equal(value(ref, "执行尝试ID"), id(26));
  assert.equal(value(ref, "F1"), "0.8888888888888888");
  const unavailable = {
    ...feedback,
    snapshot: {
      ...feedback.snapshot,
      evaluations: {
        comparable: false,
        reasons: ["冻结基准不同"],
        references: [],
        delta_second_minus_first: null,
      },
    },
  };
  const unavailableView = await load(route, historyCalls(unavailable));
  assert.equal(value(unavailableView.items[0], "比较说明"), "冻结基准不同");
  assert.equal(value(unavailableView.items[0], "后续评估可比"), "否");
  await assert.rejects(
    load(
      route,
      historyCalls({ ...feedback, snapshot: { ...feedback.snapshot, spec_digest: digest(99) } }),
    ),
    /规格不符/,
  );
});

test("所有入口在读取前复核当前管理权，接口拒绝访问时不显示历史数据", async () => {
  const first = await load(rootRoute, [list(base, page([]))]);
  const view = await detail();
  const routes = [
    rootRoute,
    detailRoute,
    ...first.choices.map((item) => item.link),
    ...view.items.map((item) => item.link).filter((link) => link?.load),
  ];
  for (const route of routes) {
    for (const grants of [
      undefined,
      { ...access, isManager: false },
      { ...access, capabilities: [] },
      { ...access, projectId: id(99) },
    ]) {
      await assert.rejects(route.load(assert.fail, null, actor, grants), { status: 403 });
    }
    await assert.rejects(route.load(assert.fail, null, { ...actor, role: "employee" }, access), {
      status: 403,
    });
  }
  const denied = new HttpFailure(403, "访问被拒绝");
  await assert.rejects(
    load(row(view, "candidates").link, [
      [path, data],
      [`${path}/candidates`, denied],
    ]),
    { status: 403 },
  );
  await assert.rejects(load(row(view, "feedback").link, [[path, denied]]), { status: 403 });
  const privileged = await load(detailRoute, [[path, data]], null, {
    ...actor,
    role: "super_admin",
  });
  assert.equal(value(row(privileged, "overview"), "已接纳任务"), "1");
});
