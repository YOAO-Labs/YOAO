import assert from "node:assert/strict";
import { test } from "node:test";
import { lineage, releases, trainedModel, trainedModels } from "../src/features/trained.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const project = id(1);
const owner = { role: "project_admin", id: id(2), edition: "team" };
const access = {
  projectId: project,
  capabilities: ["project.manage"],
  isManager: true,
  isPersonal: false,
};
const root = `/projects/${project}`;
const now = "2026-12-09T18:03:04.054321Z";
const cursor = "a=b+c/d&task=detect?#";
const digest = "ab".repeat(32);
const hidden = "not-for-display";
const url = `https://private.invalid/sample?signature=${hidden}`;
const candidate = {
  id: id(3),
  project_id: project,
  run_id: id(4),
  attempt_id: id(5),
  name: "夜景分割",
  task: "segment",
  media_type: "image",
  framework: "ultralytics",
  framework_version: "8.4.0",
  artifact: { key: hidden, sha256: digest, size_bytes: 5023 },
  classes: ["truck", "taxi"],
  bindings: ["货车", "出租车"],
  binding_digest: digest,
  provenance: {
    task: "segment",
    run_id: id(4),
    attempt_id: id(5),
    dataset_id: id(6),
    validation_digest: digest,
    base_model: { id: "YOLO11n-seg", path: hidden },
    model_return: {
      model_family: "yolo11",
      output_contract: "rle",
      runtime_qualification: { device: "cpu", password: hidden },
    },
    runtime: { env: hidden },
  },
  evaluation: {
    summary: { "metrics/mAP50-95(M)": 0, "metrics/mAP50-95(B)": 0.812345678, secret: hidden },
    validation_digest: digest,
    evaluation: {
      framework: "ultralytics",
      split: "val",
      independent_test_set: false,
      command: hidden,
    },
    per_class: [{ index: 1, name: "taxi", "precision(M)": 0, "recall(M)": null, raw: hidden }],
  },
  disposition: "archived",
  decision_sequence: 2,
  archived: true,
  is_current_release: true,
  created_at: now,
};
const installed = {
  id: id(7),
  model_version_id: candidate.id,
  registry_id: id(8),
  status: "ready",
  checked_at: now,
  created_at: now,
  error_message: null,
  receipt: {
    model_version_id: candidate.id,
    sha256: digest,
    inference_runtime: { version: "8.4.1", qualification: { device: "cpu", token: hidden } },
    download_url: url,
  },
  trial: {
    task_id: id(9),
    sample_url: url,
    score: 0,
    inference_time_ms: 0,
    sample_scope: "one_fixed_validation_image",
    result: [
      {
        class_name: "出租车",
        geometry: { type: "raster_mask", mask: { bucket: hidden, key: hidden } },
      },
    ],
  },
};
const modelPath = `${root}/trained-models/${candidate.id}`;
const more = (items, hasMore = false) => ({
  items,
  total: null,
  has_more: hasMore,
  next_cursor: hasMore ? cursor : null,
});
const detail = { model: candidate, deployments: [installed] };

async function load(route, expectedPath, result, token = null, params = {}) {
  const actual = [];
  const page = await route.load(
    async (...args) => {
      assert.equal(args.length, 1, "only GET without request bodies");
      const path = new URL(args[0], "https://local.invalid");
      actual.push(path.pathname);
      assert.deepEqual(Object.fromEntries(path.searchParams), params);
      return result;
    },
    token,
    owner,
    access,
  );
  assert.deepEqual(actual, [expectedPath]);
  assert.doesNotMatch(
    JSON.stringify(page),
    /not-for-display|private\.invalid|sample_url|download_url/,
  );
  return page;
}
const item = (page, key) => page.items.find((row) => row.id === key);
const value = (row, label) => row.facts.find((field) => field.label === label)?.value;
const choice = (page, label) => page.choices.find((entry) => entry.label === label).link;
const getDetail = () => load(trainedModel(project, candidate.id), modelPath, detail);

test("候选的归档、任务、框架、UTC 日期与名称筛选一起翻页，归档不覆盖默认标记", async () => {
  let route = trainedModels(project);
  const filters = { archive: "exclude", limit: "20" };
  for (const [label, field, input, entry] of [
    ["仅已归档模型", "archive", "only"],
    ["实例分割", "task", "segment"],
    ["Ultralytics", "framework", "ultralytics"],
    ["按 / 输入创建日期下界", "created_from", "2026-12-01", true],
    ["按 / 输入创建日期上界", "created_to", "2026-12-09", true],
  ]) {
    const page = await load(route, `${root}/trained-models`, more([candidate]), null, filters);
    route = choice(page, label);
    if (entry) route = route.search.apply(input);
    filters[field] = input;
  }
  filters.q = "夜景";
  route = route.search.apply(" 夜景 ");
  const result = await load(
    route,
    `${root}/trained-models`,
    { ...more([candidate], true), total: 23 },
    null,
    filters,
  );
  assert.equal(result.total, 23);
  assert.equal(result.nextCursor, cursor);
  assert.deepEqual(result.items[0].link, { kind: "trained", projectId: project, id: candidate.id });
  assert.equal(result.items[0].values.score, "0");
  assert.match(result.items[0].values.status, /默认预标.*已归档/);
  assert.equal(value(result.items[0], "创建时间"), now);
  const last = await load(route, `${root}/trained-models`, more([]), result.nextCursor, {
    ...filters,
    cursor,
  });
  assert.equal(last.total, null);
  assert.equal(last.nextCursor, null);
  assert.throws(() => choice(last, "按 / 输入创建日期上界").search.apply("2026-11-30"), /开始日期/);
  assert.throws(() => choice(last, "按 / 输入创建日期下界").search.apply("2026-02-30"), /有效日期/);
});

test("模型证据区分训练和推理版本、冻结数据、类别顺序、通过与失败的试用，不拉取样本", async () => {
  const failure = {
    ...installed,
    id: id(10),
    status: "failed",
    error_message: `版本不符 token=${hidden}`,
    trial: {},
    receipt: {},
  };
  const page = await load(trainedModel(project, candidate.id), modelPath, {
    model: candidate,
    deployments: [installed, failure],
  });
  assert.equal(value(item(page, "source"), "冻结数据ID"), candidate.provenance.dataset_id);
  assert.equal(value(item(page, "source"), "输出契约"), "rle");
  assert.equal(value(item(page, "evaluation"), "独立测试集"), "否");
  assert.equal(value(item(page, "evaluation"), "metrics/mAP50-95(B)"), "0.812345678");
  assert.equal(value(item(page, "per-class"), "precision(M)"), "0");
  assert.equal(value(item(page, "per-class"), "recall(M)"), "—");
  assert.equal(value(item(page, "bindings"), "1 · taxi"), "出租车");
  assert.deepEqual(item(page, "run").link, {
    kind: "run",
    projectId: project,
    id: candidate.run_id,
  });
  assert.deepEqual(item(page, "attempt").link, {
    kind: "lineage",
    projectId: project,
    nodeKind: "attempt",
    id: candidate.attempt_id,
  });
  const row = item(page, installed.id);
  assert.equal(value(row, "推理版本"), "8.4.1");
  assert.equal(value(row, "训练版本"), "8.4.0");
  assert.equal(value(row, "推理耗时（毫秒）"), "0");
  assert.equal(value(row, "结果 1"), "出租车");
  assert.equal(row.link.nodeKind, "deployment");
  assert.match(value(item(page, failure.id), "原因"), /版本不符/);
  const backend = {
    id: installed.registry_id,
    name: "服务甲",
    state: "connected",
    auth_method: "token",
    url,
    extra_params: { token: hidden },
  };
  const services = await load(item(page, "services").link, `${root}/ml-backends/available`, {
    items: [
      { backend, enabled: true },
      {
        backend: { ...backend, id: id(11), auth_method: "none", state: "disconnected" },
        enabled: false,
      },
    ],
  });
  assert.deepEqual(services.items[0].link, { kind: "instance", id: installed.registry_id });
  assert.match(services.items[1].values.status, /未启用.*未配置.*未连接/);
});

test("只有验证身份匹配的候选并排展示原始分数，缺失和不同的验证基准不比较", async () => {
  const page = await getDetail();
  const other = {
    ...candidate,
    id: id(12),
    name: "夜景改进",
    archived: false,
    disposition: "research",
    is_current_release: false,
    evaluation: { ...candidate.evaluation, summary: { "metrics/mAP50-95(M)": 0.4321 } },
  };
  const list = await load(
    item(page, "compare").link,
    `${root}/trained-models`,
    more([candidate, other]),
    null,
    { task: "segment", archive: "exclude", limit: "20" },
  );
  const route = item(list, other.id).link;
  const compare = async (model, baseline = candidate) =>
    route.load(
      async (path) => {
        if (path === modelPath) return { model: baseline, deployments: [] };
        assert.equal(path, `${root}/trained-models/${other.id}`);
        return { model, deployments: [] };
      },
      null,
      owner,
      access,
    );
  const match = await compare(other);
  assert.equal(item(match, "metrics/mAP50-95(M)").values.summary, "0 / 0.4321");
  assert.equal(item(match, "metrics/mAP50-95(B)").values.summary, "0.812345678 / —");
  assert.doesNotMatch(JSON.stringify(match), /not-for-display/);
  for (const override of [{ validation_digest: null }, { validation_digest: "f".repeat(64) }]) {
    const mismatch = await compare({ ...other, evaluation: { ...other.evaluation, ...override } });
    assert.equal(item(mismatch, "metrics/mAP50-95(M)"), undefined);
    assert.match(mismatch.summary, /分别查看/);
  }
  const libre = (model) => ({
    ...model,
    framework: "libreyolo",
    evaluation: {
      ...model.evaluation,
      comparison_identity_status: "verified",
      comparison_compatibility_digest: digest,
    },
  });
  const verified = await compare(libre(other), libre(candidate));
  assert.equal(item(verified, "metrics/mAP50-95(M)").values.summary, "0 / 0.4321");
  const unknown = await compare({ ...other, framework: "libreyolo" }, libre(candidate));
  assert.match(unknown.summary, /分别查看/);
});

test("标记历史用递减的 before，核验项目和模型，备注与记录人脱敏", async () => {
  const route = item(await getDetail(), "decisions").link;
  const note = {
    id: id(14),
    project_id: project,
    model_version_id: candidate.id,
    creator_label: `评审员 ${url}`,
    creator_id: null,
    disposition: "archived",
    sequence: 2,
    note: `后续复核 Bearer ${hidden}`,
    created_at: now,
  };
  const result = await load(
    route,
    `${modelPath}/decisions`,
    { items: [note], next_before: 2 },
    null,
    { limit: "20" },
  );
  assert.equal(result.total, null);
  assert.equal(result.nextCursor, "2");
  assert.match(result.items[0].values.note, /后续复核/);
  const last = await load(
    route,
    `${modelPath}/decisions`,
    { items: [{ ...note, sequence: 1, disposition: "declined" }], next_before: null },
    result.nextCursor,
    { limit: "20", before: "2" },
  );
  assert.equal(last.nextCursor, null);
  assert.equal(last.items[0].values.status, "暂不采用");
  for (const foreign of [{ project_id: id(13) }, { model_version_id: id(13) }]) {
    await assert.rejects(
      route.load(async () => ({ items: [{ ...note, ...foreign }] }), null, owner, access),
      /当前模型/,
    );
  }
  await assert.rejects(
    route.load(async () => ({ items: [note], next_before: 2 }), "2", owner, access),
    /序号/,
  );
});

test("发布、回退与停用按任务隔离，当前选择不依赖本页行序", async () => {
  const path = `${root}/model-releases`;
  const first = await load(
    releases(project),
    path,
    {
      ...more([]),
      total: 0,
      task: "detect",
      generation: 0,
      current_release_id: null,
      current: null,
    },
    null,
    { task: "detect", limit: "20" },
  );
  assert.equal(first.total, 0);
  const release = {
    id: id(16),
    project_id: project,
    task: "segment",
    model_version_id: candidate.id,
    deployment_id: installed.id,
    generation: 3,
    rollback_from_id: id(17),
    previous_release_id: id(18),
    snapshot: {
      registry_id: installed.registry_id,
      sha256: digest,
      provenance: { private: hidden },
    },
    created_at: now,
  };
  const history = {
    ...more([release], true),
    task: "segment",
    current_release_id: release.id,
    generation: 3,
    current: release,
  };
  const route = choice(first, "实例分割");
  const page = await load(route, path, history, null, { task: "segment", limit: "20" });
  assert.equal(value(page.items[0], "回退目标ID"), id(17));
  assert.equal(value(page.items[0], "上次发布ID"), id(18));
  assert.deepEqual(page.items[0].link, {
    kind: "lineage",
    projectId: project,
    nodeKind: "release",
    id: release.id,
  });
  const off = {
    ...release,
    id: id(18),
    model_version_id: null,
    deployment_id: null,
    snapshot: {},
    generation: 2,
    rollback_from_id: null,
    previous_release_id: id(17),
  };
  const previous = await load(route, path, { ...history, ...more([off]) }, page.nextCursor, {
    task: "segment",
    limit: "20",
    cursor,
  });
  assert.equal(value(previous.items[0], "当前选择"), "否");
  assert.match(previous.items[0].values.status, /停用/);
  assert.equal(choice(previous, "当前默认预标模型").id, candidate.id);
  for (const mismatch of [
    { task: "detect" },
    { current: { ...release, project_id: id(13) } },
    { items: [{ ...release, task: "detect" }] },
  ]) {
    await assert.rejects(
      route.load(async () => ({ ...history, ...mismatch }), null, owner, access),
      /不符/,
    );
  }
});

const node = (kind, n) => ({
  kind,
  id: id(n),
  name: `记录 ${n}`,
  status: "ready",
  created_at: now,
  facts: { token: hidden },
});
const lineagePath = `${root}/model-lineage/model/${candidate.id}`;
const origin = {
  node: {
    ...node("model", 3),
    facts: { weights_sha256: digest, frozen_dataset_id: id(6), secret: hidden },
  },
  inputs: [
    {
      relation: "exact_attempt",
      target: { ...node("attempt", 5), facts: { run_id: id(4), ordinal: "2" } },
    },
    { relation: "training_data", target: null, gap: `来源缺失 ${url}` },
  ],
  sections: [
    "deployments",
    "releases",
    "evaluations",
    "initialized_runs",
    "initialization_recipes",
    "predictions",
  ],
  relation: null,
  items: [],
  next_cursor: null,
};

test("谱系保留精确尝试与来源缺口，按关系独立翻页，不根据冻结 ID 补造来源", async () => {
  const route = lineage(project, "model", candidate.id);
  const page = await load(route, lineagePath, origin, null, { limit: "20" });
  assert.equal(value(item(page, "node"), "冻结数据 ID"), id(6));
  assert.equal(item(page, "node").link.kind, "trained");
  assert.deepEqual(item(page, "exact_attempt").link, {
    kind: "lineage",
    nodeKind: "attempt",
    id: id(5),
    projectId: project,
  });
  assert.equal(item(page, "training_data").link, undefined);
  assert.match(item(page, "training_data").values.summary, /来源缺失/);
  const relation = "initialization_recipes";
  const linked = item(page, relation).link;
  const related = {
    ...origin,
    relation,
    items: [node("recipe_revision", 23)],
    next_cursor: cursor,
  };
  const first = await load(linked, lineagePath, related, null, { limit: "20", relation });
  assert.equal(first.total, null);
  assert.deepEqual(first.items[0].link, {
    kind: "lineage",
    projectId: project,
    nodeKind: "recipe_revision",
    id: id(23),
  });
  const last = await load(
    linked,
    lineagePath,
    { ...related, items: [], next_cursor: null },
    first.nextCursor,
    { limit: "20", relation, cursor },
  );
  assert.equal(last.nextCursor, null);
  for (const mismatch of [
    { node: node("model", 12) },
    { relation: "deployments" },
    { items: [node("recipe", 23)] },
  ]) {
    await assert.rejects(
      linked.load(async () => ({ ...related, ...mismatch }), null, owner, access),
      /不符/,
    );
  }
  await assert.rejects(
    linked.load(async () => related, cursor, owner, access),
    /游标/,
  );
});

test("使用量不把零、至少和来源身份缺失混为一谈", async () => {
  const route = lineage(project, "model", candidate.id);
  const page = await load(route, lineagePath, origin, null, { limit: "20" });
  const relation = "predictions";
  for (const [retained_count, truncated, expected] of [
    [0, false, "0 条"],
    [1000, true, "至少 1000 条"],
    [null, false, "无法核对"],
  ]) {
    const usage = {
      retained_count,
      truncated,
      limit: 1000,
      scope: "retained_attributable_predictions",
      unavailable_reason: retained_count === null ? "candidate_identity_incomplete" : null,
    };
    const result = await load(
      item(page, relation).link,
      lineagePath,
      { ...origin, usage, relation },
      null,
      { limit: "20", relation },
    );
    assert.equal(result.items[0].values.value, expected);
    assert.match(result.summary, /不代表模型从未使用/);
    assert.equal(result.nextCursor, null);
  }
});

test("项目路由与链接重新核验权限，拒绝非法 ID、越权响应和失效的模型关系", async () => {
  const page = await getDetail();
  const source = await load(lineage(project, "model", candidate.id), lineagePath, origin, null, {
    limit: "20",
  });
  let calls = 0;
  const noRead = async () => {
    calls++;
  };
  for (const route of [
    trainedModels(project),
    trainedModel(project, candidate.id),
    releases(project),
    lineage(project, "model", candidate.id),
    item(page, "decisions").link,
    item(page, "services").link,
    item(page, "compare").link,
    item(source, "deployments").link,
  ]) {
    for (const grant of [
      undefined,
      { ...access, projectId: id(13) },
      { ...access, isManager: false },
      { ...access, capabilities: [] },
    ]) {
      await assert.rejects(route.load(noRead, null, owner, grant), /管理权限/);
    }
    await assert.rejects(route.load(noRead, null, { role: "annotator" }, access), /管理权限/);
  }
  assert.throws(() => lineage(project, "../run", id(4)), /节点类型/);
  await assert.rejects(
    trainedModel(project, "../fake").load(noRead, null, owner, access),
    /ID 无效/,
  );
  await assert.rejects(
    lineage(project, "model", "bad").load(noRead, null, owner, access),
    /ID 无效/,
  );
  assert.equal(calls, 0);
  const route = trainedModel(project, candidate.id);
  for (const stale of [
    { model: { ...candidate, id: id(13) } },
    { model: { ...candidate, project_id: id(13) } },
    { deployments: [{ ...installed, model_version_id: id(13) }] },
  ]) {
    await assert.rejects(
      route.load(async () => ({ ...detail, ...stale }), null, owner, access),
      /不符/,
    );
  }
  const denied = Object.assign(new Error("无权读取"), { status: 403 });
  await assert.rejects(
    route.load(
      async () => {
        throw denied;
      },
      null,
      owner,
      access,
    ),
    (error) => error === denied,
  );
});
