import assert from "node:assert/strict";
import { test } from "node:test";
import {
  automation,
  recipe,
  recipes,
  studies,
  study,
  trainingOptions,
} from "../src/features/recipes.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const [
  projectId,
  recipeId,
  revisionId,
  previousId,
  studyId,
  runId,
  attemptId,
  datasetId,
  modelId,
  batchId,
  policyId,
  triggerId,
  firstId,
  secondId,
  foreign,
] = Array.from(
  { length: 15 },
  (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
);
const actor = {
  id: "00000000-0000-4000-8000-000000000900",
  role: "project_admin",
  edition: "team",
};
const access = { projectId, isManager: true, capabilities: ["project.read", "project.manage"] };
const base = `/projects/${projectId}`;
const digest = "a".repeat(64);
const otherDigest = "b".repeat(64);
const cursor = "+/= &?中文";
const date = "2026-11-14T06:09:34.101Z";
const signed = "https://private.invalid/file?token=PRIVATE";
const last = (items) => ({ total: null, items, next_cursor: null, has_more: false });
const more = (items) => ({ total: 22, items, next_cursor: cursor, has_more: true });

async function load(route, replies, page = null) {
  const read = async (path, body) => {
    assert.equal(body, undefined);
    const url = new URL(path, "https://test.invalid");
    const answer = replies[url.pathname];
    assert.ok(Object.hasOwn(replies, url.pathname), `unexpected GET ${path}`);
    return typeof answer === "function" ? answer(url.searchParams) : answer;
  };
  const result = await route.load(read, page, actor, access);
  assert.doesNotMatch(
    JSON.stringify(result),
    /PRIVATE|private\.invalid|raw command|hidden-key|\u001b/,
  );
  return result;
}
function value(row, label) {
  const fact = row.facts.find((f) => f.label === label);
  assert.ok(fact, `missing ${label}`);
  return fact.value;
}
function row(page, id) {
  const item = page.items.find((item) => item.id === id);
  assert.ok(item, `missing ${id}`);
  return item;
}
async function denied(route) {
  const noRead = () => assert.fail("unauthorized GET");
  for (const [user, grant] of [
    [actor, undefined],
    [actor, { ...access, projectId: foreign }],
    [actor, { ...access, isManager: false }],
    [actor, { ...access, capabilities: ["project.read"] }],
    [{ ...actor, role: "employee" }, access],
  ]) {
    await assert.rejects(route.load(noRead, null, user, grant), { status: 403 });
  }
}

test("project routes reauthorize on load, validate path IDs and propagate API denial", async () => {
  for (const route of [
    trainingOptions(projectId),
    recipes(projectId),
    recipe(projectId, recipeId),
    studies(projectId),
    study(projectId, studyId),
    automation(projectId),
  ]) {
    await denied(route);
  }
  const noRead = () => assert.fail("invalid path requested");
  assert.throws(() => recipes("../admin"), /ID/);
  for (const route of [recipe(projectId, "../"), study(projectId, "a?x=1")]) {
    await assert.rejects(route.load(noRead, null, actor, access), /ID/);
  }
  const error = new HttpFailure(403, "权限变化");
  await assert.rejects(
    recipes(projectId).load(
      async () => {
        throw error;
      },
      null,
      actor,
      access,
    ),
    (e) => e === error,
  );
});

const schemaIdentity = {
  framework: "ultralytics",
  framework_version: "8.4.0",
  model_family: "yolo11",
  task: "detect",
  adapter_revision: 3,
  schema_id: "ultralytics/yolo11/detect",
  schema_digest: digest,
};
const capabilities = {
  tasks: ["detect"],
  resume: true,
  artifact_download: true,
  model_registration: false,
};
const catalogPath = `${base}/training-runs/catalog`;
const catalog = {
  enabled: true,
  online: false,
  busy: false,
  resource_id: "cpu:0",
  last_seen_at: date,
  items: [
    {
      framework: "ultralytics",
      version: "8.4.0",
      plugin_id: "trainer",
      execution_mode: "local_process",
      requires_gpu: false,
      capabilities,
      parameter_schemas: [
        { ...schemaIdentity, field_count: 4, editable_count: 2, compatible: null },
      ],
      base_models: [
        {
          id: "yolo11n",
          model_family: "yolo11",
          task: "detect",
          compatible: null,
          unavailable_reason: `离线 ${signed}`,
          object_key: "hidden-key",
          capabilities,
        },
      ],
    },
  ],
};
const schemaPath = `${base}/training-runs/parameter-schema`;
const field = {
  key: "mixup",
  label: "混合概率",
  group: "augment",
  status: "editable",
  aliases: ["mixup_prob"],
  default: 0,
  native_default: 0.1,
  native_type: "float",
  reason: `增强 ${signed}`,
  rules: { type: "number", minimum: 0, maximum: 1, arbitrary: "PRIVATE" },
};
const schema = {
  ...schemaIdentity,
  source: signed,
  source_sha256: digest,
  groups: { augment: "增强", general: "基础" },
  fields: [
    field,
    {
      ...field,
      key: "amp",
      group: "general",
      default: false,
      native_default: true,
      rules: { type: "boolean" },
    },
    {
      ...field,
      key: "device",
      status: "platform-managed",
      default: "cuda:0",
      native_default: "auto",
      rules: {},
    },
    {
      ...field,
      key: "opaque",
      status: "unqualified",
      default: "raw command",
      native_default: "hidden-key",
      rules: { enum: ["PRIVATE"] },
    },
  ],
};

test("catalog distinguishes offline and unknown compatibility; parameter search intersects status and group without loading previews", async () => {
  const page = await load(trainingOptions(projectId), { [catalogPath]: catalog });
  const model = page.items.find((r) => r.values.name === "yolo11n");
  assert.equal(model.values.status, "未核实");
  assert.match(model.values.reason, /离线/);
  assert.equal(value(model, "需要GPU"), "否");
  await denied(model.link);
  const fields = await load(model.link, {
    [schemaPath]: (q) => {
      assert.equal(q.get("framework"), "ultralytics");
      assert.equal(q.get("base_model"), "yolo11n");
      return schema;
    },
  });
  assert.equal(value(row(fields, "amp"), "默认值"), "否");
  assert.equal(value(row(fields, "device"), "默认值"), "cuda:0");
  assert.equal(value(row(fields, "mixup"), "原生默认值"), "0.1");
  assert.match(value(row(fields, "mixup"), "允许范围"), /最小值 0.*最大值 1/);
  const byGroup = fields.choices.find((c) => c.label.includes("增强")).link;
  const byAlias = await load(byGroup.search.apply("MIXUP_PROB"), { [schemaPath]: schema });
  const byStatus = byAlias.choices.find((c) => c.label.includes("支持编辑")).link;
  const result = await load(byStatus, { [schemaPath]: schema });
  assert.deepEqual(
    result.items.map((r) => [r.id, r.values.value]),
    [["mixup", "0"]],
  );
  assert.equal((await load(byStatus.search.apply("不存在"), { [schemaPath]: schema })).total, 0);
  for (const change of [
    { framework: "other" },
    { schema_digest: otherDigest },
    { task: "segment" },
  ]) {
    await assert.rejects(load(model.link, { [schemaPath]: { ...schema, ...change } }), /不一致/);
  }
});

test("preview qualification is independent of catalog availability and never fetches preview content", async () => {
  const page = await load(trainingOptions(projectId), {
    [catalogPath]: { ...catalog, enabled: false, items: [] },
  });
  const route = row(page, "preview").link;
  await denied(route);
  const preview = await load(route, {
    [`${base}/training-previews/capabilities`]: {
      qualified: true,
      busy: false,
      online: false,
      resource_id: "cpu:0",
      reason: "心跳过期 token=PRIVATE",
      policy_digest: digest,
      policy: {
        revision: 1,
        hidden: "PRIVATE",
        limits: { outputs: 4, cpu_seconds: 30, token: "PRIVATE" },
      },
    },
  });
  const facts = Object.fromEntries(preview.items.map(({ values }) => [values.label, values.value]));
  assert.equal(facts["通过资格验证"], "是");
  assert.equal(facts["在线"], "否");
  assert.match(facts["原因"], /心跳过期/);
  assert.equal(facts["输出图片数"], "4");
});

const recipePath = `${base}/training-recipes`;
const headPath = `${recipePath}/${recipeId}`;
const configuration = {
  identity: schemaIdentity,
  user_values: { patience: 0, optimizer: "AdamW", arbitrary: "PRIVATE", api_key: "hidden-key" },
  effective_values: {
    patience: 0,
    amp: false,
    freeze: [0, 2],
    log: "PRIVATE",
    path: "hidden-key",
    unknown: "raw command",
  },
  inactive_fields: ["freeze"],
};
const snapshot = {
  framework: "ultralytics",
  framework_version: "8.4.0",
  base_model: { id: "yolo11n", sha256: digest },
  configuration,
  secret: "PRIVATE",
};
const origin = {
  kind: "recipe",
  recipe_id: recipeId,
  revision_id: previousId,
  ordinal: 1,
  digest: otherDigest,
  label: "初版",
  modified: false,
};
const head = {
  id: recipeId,
  project_id: projectId,
  head_revision: 2,
  archived: false,
  source_available: true,
  compatible: true,
  incompatibility: null,
  revision: {
    id: revisionId,
    project_id: projectId,
    recipe_id: recipeId,
    creator_id: actor.id,
    ordinal: 2,
    name: "道路目标",
    description: `说明 ${signed}`,
    snapshot_digest: digest,
    created_at: date,
    origin,
    snapshot,
  },
};
const previous = {
  ...head,
  archived: true,
  compatible: false,
  incompatibility: `缺权重 ${signed}`,
  source_available: false,
  revision: {
    ...head.revision,
    ordinal: 1,
    id: previousId,
    snapshot_digest: otherDigest,
    origin: { kind: "clone", run_id: runId, attempt_id: attemptId, label: "旧实验" },
  },
};

test("recipe archive filter survives opaque cursors; revision navigation verifies snapshot and retains historical values", async () => {
  const list = await load(recipes(projectId), {
    [recipePath]: (q) => {
      assert.equal(q.get("include_archived"), "false");
      return more([head]);
    },
  });
  assert.deepEqual(list.items[0].link, { kind: "recipe", projectId, id: recipeId });
  const archived = await load(
    list.choices[0].link,
    {
      [recipePath]: (q) => {
        assert.equal(q.get("cursor"), cursor);
        assert.equal(q.get("include_archived"), "true");
        return last([{ ...head, archived: true }]);
      },
    },
    list.nextCursor,
  );
  assert.equal(archived.total, null);
  assert.equal(archived.items[0].values.status, "已归档");
  const page = await load(recipe(projectId, recipeId), { [headPath]: head });
  assert.equal(value(row(page, "overrides"), "optimizer"), "AdamW");
  assert.equal(value(row(page, "overrides"), "patience"), "0");
  assert.equal(value(row(page, "effective"), "amp"), "否");
  assert.equal(value(row(page, "effective"), "freeze"), "0、2");
  assert.ok(
    page.items.some(({ link }) => link?.nodeKind === "recipe_revision" && link.id === revisionId),
  );
  const route = row(page, "history").link;
  await denied(route);
  const revisions = await load(
    route,
    {
      [`${headPath}/revisions`]: (q) => {
        assert.equal(q.get("cursor"), cursor);
        assert.equal(q.has("include_archived"), false);
        return last([previous]);
      },
    },
    cursor,
  );
  const pinned = row(revisions, previousId).link;
  await denied(pinned);
  const detail = await load(pinned, {
    [headPath]: (q) => {
      assert.equal(q.get("revision_id"), previousId);
      return previous;
    },
  });
  assert.equal(value(row(detail, "recipe"), "来源可用"), "否");
  assert.equal(row(detail, "origin").link, undefined);
  assert.match(value(row(detail, "recipe"), "不兼容原因"), /缺权重/);
  await assert.rejects(load(pinned, { [headPath]: head }), /修订/);
  await assert.rejects(
    load(row(page, "origin").link, {
      [headPath]: { ...previous, revision: { ...previous.revision, snapshot_digest: digest } },
    }),
    /摘要/,
  );
});

test("foreign recipes, mismatched parents, archive leaks and looping cursors fail closed", async () => {
  for (const bad of [
    { ...head, project_id: foreign },
    { ...head, archived: true },
    { ...head, revision: { ...head.revision, recipe_id: foreign } },
  ]) {
    await assert.rejects(load(recipes(projectId), { [recipePath]: last([bad]) }), /配方/);
  }
  await assert.rejects(load(recipes(projectId), { [recipePath]: more([head]) }, cursor), /格式/);
  await assert.rejects(
    load(recipe(projectId, recipeId), {
      [headPath]: {
        ...head,
        revision: {
          ...head.revision,
          snapshot: {
            ...snapshot,
            initialization: { model_version_id: modelId, project_id: foreign },
          },
        },
      },
    }),
    /初始化/,
  );
});

const studyPath = `${base}/training-studies`;
const detailPath = `${studyPath}/${studyId}`;
const summary = {
  id: studyId,
  name: "学习率网格",
  status: "blocked",
  scheduling: true,
  message: `时间待核实 ${signed}`,
  created_at: date,
};
const first = { id: firstId, ordinal: 1, values: { lr0: 0.01 }, config_digest: digest };
const second = { id: secondId, ordinal: 2, values: { lr0: 0.02 }, config_digest: otherDigest };
const config = { ...snapshot, dataset_id: datasetId, trainer_plugin: { raw: "PRIVATE" } };
const search = {
  ...summary,
  project_id: projectId,
  plan_digest: digest,
  plan: {
    study_id: studyId,
    policy_digest: digest,
    direction: "maximize",
    objective: "metrics/mAP50",
    planned_epochs: 20,
    origin,
    grid: { lr0: [0.01, 0.02] },
    budgets: { max_trials: 2, max_planned_epochs: 20, max_native_seconds: 100 },
    trials: [
      { ...first, config },
      { ...second, config },
    ],
  },
  accounting: {
    consumed_seconds: 2.15,
    reserved_seconds: 0,
    remaining_seconds: 97.85,
    overrun_seconds: 0,
    unknown_attempt_ids: [foreign],
  },
  trials: [
    {
      ...first,
      planned_epochs: 10,
      run_id: runId,
      status: "succeeded",
      actual_epochs: 5,
      completion: "early_stopped",
      queue_seconds: 0,
      lease_seconds: 10,
      native_seconds: 2.15,
      native_time_unknown: false,
      result_error: null,
      result: {
        value: 0,
        compatibility_digest: digest,
        attempt_id: attemptId,
        report_sha256: digest,
        weights_sha256: otherDigest,
      },
    },
    {
      ...second,
      planned_epochs: 10,
      run_id: null,
      status: "skipped",
      actual_epochs: null,
      completion: null,
      queue_seconds: null,
      lease_seconds: null,
      native_seconds: 0,
      native_time_unknown: false,
      result: null,
      result_error: null,
    },
  ],
  rankings: [{ compatibility_digest: digest, trial_ids: [firstId] }],
};

test("study links only admitted runs, separates missing metrics and unknown native time from zero and preserves server ranking", async () => {
  const list = await load(
    studies(projectId),
    {
      [studyPath]: (q) => {
        assert.equal(q.get("cursor"), cursor);
        return last([{ ...summary, trial_count: 2 }]);
      },
    },
    cursor,
  );
  assert.deepEqual(list.items[0].link, { kind: "study", projectId, id: studyId });
  const page = await load(study(projectId, studyId), { [detailPath]: search });
  assert.deepEqual(row(page, firstId).link, { kind: "run", projectId, id: runId });
  assert.equal(value(row(page, firstId), "原始值"), "0");
  assert.match(value(row(page, firstId), "组内排名"), /第 1 名/);
  assert.equal(value(row(page, firstId), "累计排队（秒）"), "0");
  assert.equal(row(page, secondId).link, undefined);
  assert.equal(value(row(page, secondId), "原始值"), "—");
  assert.equal(value(row(page, "accounting"), "余额"), "97.85");
  assert.ok(page.items.some(({ link }) => link?.kind === "version" && link.id === datasetId));
  assert.ok(page.items.some(({ link }) => link?.nodeKind === "attempt" && link.id === attemptId));
  const unknown = await load(study(projectId, studyId), {
    [detailPath]: {
      ...search,
      trials: [
        { ...search.trials[0], native_time_unknown: true, native_seconds: 0 },
        search.trials[1],
      ],
    },
  });
  assert.match(value(row(unknown, firstId), "原生时间"), /未知/);
  for (const change of [
    { project_id: foreign },
    { id: foreign },
    { plan: { ...search.plan, study_id: foreign } },
    { rankings: [{ compatibility_digest: otherDigest, trial_ids: [firstId] }] },
  ]) {
    await assert.rejects(
      load(study(projectId, studyId), { [detailPath]: { ...search, ...change } }),
      /搜索|排名/,
    );
  }
});

const policyPath = `${base}/learning-policy`;
const historyPath = `${policyPath}/triggers`;
const project = {
  id: projectId,
  data_type: "image",
  tool_bindings: { bbox: { enabled: true }, region: { enabled: true } },
};
const policy = {
  id: policyId,
  project_id: projectId,
  task: "segment",
  creator_id: actor.id,
  revision: 3,
  enabled: false,
  state: "suspended",
  message: `数据变化 ${signed}`,
  baseline_dataset_id: datasetId,
  blocked_train_digest: digest,
  last_checked_at: date,
  next_check_at: null,
  last_started_at: date,
  config: {
    parent_id: datasetId,
    batch_id: batchId,
    template: { ...snapshot, base_model: { id: "yolo11n-seg" } },
    bridge: "ultralytics-instance-rle-1",
    min_changed_samples: 4,
    cooldown_minutes: 0,
    check_interval_minutes: 5,
    parameters: { seed: 0 },
    configuration: { ...configuration, identity: { ...schemaIdentity, task: "segment" } },
    origin,
    secret: "hidden-key",
  },
};
const trigger = {
  id: triggerId,
  policy_revision: 2,
  status: "failed",
  dataset_id: datasetId,
  run_id: runId,
  train_digest: digest,
  validation_digest: otherDigest,
  candidate_digest: digest,
  changed_samples: 0,
  message: "节点离线 Bearer PRIVATE",
  created_at: date,
  completed_at: date,
};

test("automation preserves task across history pages, shows exact trigger reasons and reloads the selected record before navigating", async () => {
  const detect = await load(automation(projectId), {
    [base]: project,
    [policyPath]: (q) => {
      assert.equal(q.get("task"), "detect");
      return null;
    },
  });
  assert.match(detect.summary, /尚未配置/);
  const segment = detect.choices.find((choice) => choice.label === "实例分割").link;
  await denied(segment);
  const page = await load(segment, {
    [base]: project,
    [policyPath]: (q) => {
      assert.equal(q.get("task"), "segment");
      return policy;
    },
  });
  assert.equal(value(row(page, "policy"), "启用"), "否");
  assert.equal(value(row(page, "policy"), "上次检查"), date);
  assert.equal(value(row(page, "scope"), "冷却时间（分钟）"), "0");
  assert.deepEqual(row(page, "scope").link, { kind: "batch", projectId, batchId });
  assert.ok(page.items.some(({ link }) => link?.kind === "version" && link.id === datasetId));
  const history = row(page, "history").link;
  await denied(history);
  const firstPage = await load(history, {
    [historyPath]: (q) => {
      assert.equal(q.get("task"), "segment");
      return more([{ ...trigger, id: foreign }]);
    },
  });
  const replies = {
    [historyPath]: (q) => {
      assert.equal(q.get("task"), "segment");
      assert.equal(q.get("cursor"), cursor);
      return last([trigger]);
    },
  };
  const secondPage = await load(history, replies, firstPage.nextCursor);
  const record = row(secondPage, triggerId);
  assert.equal(value(record, "变化样本数"), "0");
  assert.match(value(record, "原因"), /节点离线/);
  await denied(record.link);
  const detail = await load(record.link, replies);
  assert.deepEqual(row(detail, "run").link, { kind: "run", projectId, id: runId });
  assert.ok(detail.items.some(({ link }) => link?.kind === "version" && link.id === datasetId));
  await assert.rejects(load(record.link, { [historyPath]: last([]) }), /不在此页/);
  await assert.rejects(
    load(segment, { [base]: project, [policyPath]: { ...policy, task: "detect" } }),
    /不一致/,
  );
});

test("automation follows enabled image tools and never broadens a stale selection", async () => {
  const noTools = await load(automation(projectId), { [base]: { ...project, data_type: "video" } });
  assert.equal(noTools.items.length, 0);
  const segmentation = { ...project, tool_bindings: { region: { enabled: true } } };
  const segmentOnly = await load(automation(projectId), {
    [base]: segmentation,
    [policyPath]: (q) => {
      assert.equal(q.get("task"), "segment");
      return policy;
    },
  });
  assert.match(segmentOnly.summary, /实例分割/);
  await assert.rejects(
    load(automation(projectId), {
      [base]: segmentation,
      [policyPath]: { ...policy, project_id: foreign },
    }),
    /项目/,
  );
});
