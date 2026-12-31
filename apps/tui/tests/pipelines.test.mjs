import assert from "node:assert/strict";
import test from "node:test";
import { pipeline, pipelines, projectAI } from "../src/features/pipelines.ts";

const id = (n) => `11111111-2222-4333-8444-${String(n).padStart(12, "0")}`;
const pid = id(1),
  uid = id(2),
  backend = id(3),
  plan = id(4),
  batchId = id(5),
  versionId = id(6);
const actor = { id: uid, role: "project_admin", edition: "team" };
const access = {
  projectId: pid,
  capabilities: ["project.manage"],
  isManager: true,
  isPersonal: false,
};
const project = {
  id: pid,
  name: "道路",
  display_id: "P1",
  type_key: "bbox",
  data_type: "image",
  ai_enabled: false,
  ai_interactive_enabled: false,
  box_threshold: 0,
  text_threshold: 0.1,
  iou_dedup_threshold: 0,
  ml_backend_id: backend,
  total_tasks: 23,
  classes_config: { 行人: { alias: "human，Person;walker" }, vehicle: {} },
  default_variants: { [backend]: { size: "tiny", api_key: "LEAK" } },
};
const detector = {
  id: "detect-v2",
  display_name: "道路检测",
  task: "detect",
  supported_inputs: ["full_image"],
  supported_geometric_outputs: ["bbox"],
  is_interactive: false,
  resource_profile: { device: "cpu", batchable: true },
  classes: [
    { index: 0, name: "person" },
    { index: 1, name: "vehicle" },
    { index: 2, name: "sign" },
  ],
  params: { auth: "LEAK" },
};
const classify = {
  id: "color",
  task: "classify",
  supported_inputs: ["crop"],
  output_attribute_types: ["class"],
  resource_profile: { device: "CPU", batchable: true },
};
const service = {
  id: backend,
  project_id: pid,
  name: "路侧",
  url: "https://LEAK",
  state: "connected",
  extra_params: { token: "LEAK" },
  is_interactive: false,
  health_meta: {
    host: "LEAK",
    capabilities: { protocol_version: "2", models: [detector, classify] },
  },
  last_checked_at: "2026-03-07T10:01:02Z",
};
const root = {
  stage: 7,
  parent_stage: null,
  ml_backend_id: backend,
  model_id: detector.id,
  task: "detect",
  class_filter: [0, 1],
  source: { kind: "dataset", data_type: "image", url: "LEAK" },
  model_variants: { size: "tiny", token: "LEAK" },
  params: {
    confidence: 0,
    agnostic_nms: false,
    text: "LEAK",
    nested: { tunnel: "LEAK" },
    endpoint: "https://LEAK",
  },
};
const child = {
  stage: 12,
  parent_stage: 7,
  ml_backend_id: backend,
  model_id: classify.id,
  task: "classify",
  parent_class_filter: ["person"],
  input: { mode: "crop" },
  roi: { mode: "crop", pad: 0, private: "LEAK" },
  write: { target: "attributes", keys: ["hue"] },
  label: "car",
  on_failure: "drop_box",
};
const saved = {
  id: plan,
  project_id: pid,
  created_by: uid,
  created_by_name: "管理员",
  scope: "private",
  is_default: true,
  name: "街景管线",
  usage_count: 0,
  created_at: "2026-02-03T15:19:58Z",
  updated_at: "2026-02-03T15:30:28Z",
  stages: [child, root],
};
const shared = {
  ...saved,
  id: id(7),
  scope: "organization",
  organization_id: id(8),
  project_id: null,
  is_default: false,
  name: "联合",
};
const video = {
  ...shared,
  id: id(9),
  scope: "public",
  organization_id: null,
  name: "跟踪",
  stages: [{ ...root, source: { data_type: "video", execution_unit: "frame" } }],
};
const foreign = { ...saved, id: id(10), project_id: id(11), name: "其他项目" };
const base = `/projects/${pid}`;
const services = `${base}/ml-backends`;
const detail = `/project-pipelines/${plan}`;
const paths = {
  [base]: project,
  [services]: [service],
  [detail]: saved,
  "/project-pipelines": [saved, shared, video, foreign],
};
const cursor = "A+/=&:页";
function reader(overrides = {}) {
  const responses = { ...paths, ...overrides };
  return async (path, body) => {
    assert.equal(body, undefined);
    const [url, params] = path.split("?");
    assert.ok(Object.hasOwn(responses, url), `unexpected read: ${path}`);
    const value = responses[url];
    return typeof value === "function" ? value(new URLSearchParams(params)) : value;
  };
}
function row(page, key) {
  const item = page.items.find((r) => r.id === key);
  assert.ok(item, `missing ${key}`);
  return item;
}
function fields(item) {
  return Object.fromEntries(item.facts.map((f) => [f.label, f.value]));
}
function load(route, read = reader(), after = null) {
  return route.load(read, after, actor, access);
}
function page(items, total = items.length, next = null) {
  return { items, total, next_cursor: next, has_more: next != null };
}
function clean(data) {
  assert.doesNotMatch(JSON.stringify(data), /LEAK|https?:\/\/|\u001b/);
}

test("管理权限随项目和当前账号重新检查，拒绝错误父资源与越权详情", async () => {
  let reads = 0;
  const unexpected = async () => {
    reads++;
  };
  for (const route of [
    pipelines(),
    pipeline(plan),
    projectAI(pid),
    pipelines(pid),
    pipeline(plan, pid),
  ]) {
    await assert.rejects(route.load(unexpected, null, { ...actor, role: "employee" }, access), {
      status: 403,
    });
    if (route.projectId)
      await assert.rejects(route.load(unexpected, null, actor, { ...access, projectId: id(99) }), {
        status: 403,
      });
  }
  await assert.rejects(load(pipeline("../x"), unexpected), /ID/);
  assert.equal(reads, 0);
  for (const result of [
    foreign,
    { ...foreign, id: plan },
    { ...saved, created_by: id(88) },
    { ...saved, scope: "public" },
  ]) {
    await assert.rejects(load(pipeline(plan, pid), reader({ [detail]: result })), /不符/);
  }
  await assert.rejects(
    load(projectAI(pid), reader({ [base]: { ...project, id: id(21) } })),
    /不符/,
  );
  await assert.rejects(
    load(pipeline(plan, pid), reader({ [services]: [{ ...service, project_id: id(99) }] })),
    /不符/,
  );
  const denied = Object.assign(new Error("访问被拒绝"), { status: 403 });
  await assert.rejects(
    load(
      pipelines(),
      reader({
        "/project-pipelines": () => {
          throw denied;
        },
      }),
    ),
    (e) => e === denied,
  );
});

test("全局范围、模态和关键字组合；项目仅返回本项目私有及兼容共享管线", async () => {
  const global = await load(pipelines());
  assert.equal(global.total, 4);
  assert.equal(global.nextCursor, null);
  assert.equal(fields(row(global, plan)).使用次数, "0");
  const org = global.choices.find((c) => c.label === "组织共享").link;
  const filtered = reader({
    "/project-pipelines": (q) => {
      assert.equal(q.get("scope"), "organization");
      return [shared, { ...video, scope: "organization", organization_id: id(8) }];
    },
  });
  const orgList = await load(org.search.apply("DETECT-V2"), filtered);
  const frames = orgList.choices.find((c) => c.label === "视频").link;
  assert.deepEqual(
    (await load(frames, filtered)).items.map((r) => r.id),
    [video.id],
  );
  assert.equal((await load(frames.search.apply("color"), filtered)).total, 0);
  const scoped = await load(pipelines(pid));
  assert.deepEqual(
    scoped.items.map((r) => r.id),
    [plan, shared.id],
  );
  assert.deepEqual(row(scoped, shared.id).link, {
    kind: "pipeline",
    id: shared.id,
    projectId: pid,
  });
  assert.deepEqual(
    (await load(pipelines(pid), reader({ [base]: { ...project, data_type: "video" } }))).items.map(
      (r) => r.id,
    ),
    [video.id],
  );
});

test("项目方案按真实非零根号排序；匹配、筛选、ROI 零值、参数和 CPU 估算可查且无敏感内容", async () => {
  const graph = await load(pipeline(plan, pid));
  assert.deepEqual(
    graph.items.slice(1).map((r) => r.values.stage),
    ["7 · 根", "12 ← 7"],
  );
  const header = fields(row(graph, "graph"));
  assert.equal(header.根阶段, "7");
  assert.equal(header.快照估算队列, "CPU");
  assert.equal(header.有提示的阶段, "0");
  const source = fields(graph.items[1]),
    downstream = fields(graph.items[2]);
  assert.equal(source.类别索引筛选, "0、1");
  assert.equal(source.confidence, "0");
  assert.equal(source.agnostic_nms, "否");
  assert.equal(source.size, "tiny");
  assert.equal(source["0 · person"], "别名 → 行人");
  assert.equal(source["1 · vehicle"], "同名 → vehicle");
  assert.ok(!("2 · sign" in source));
  assert.equal(downstream.父类筛选, "person");
  assert.equal(downstream.ROI外扩比例, "0");
  assert.equal(downstream.属性键, "hue");
  assert.match(downstream.失败策略, /drop_box/);
  assert.deepEqual(graph.items[1].link, { kind: "instance", id: backend });
  clean(graph);
});

test("逐阶段定位父输出、子输入、属性冲突、深度、失败策略和缺失声明；不误判 OCR", async () => {
  const stages = [
    root,
    child,
    { ...child, stage: 13 },
    { ...child, stage: 14, parent_stage: 12, write: { target: "intermediate" }, roi: { pad: 1 } },
    { ...child, stage: 15, parent_stage: 14, model_id: "ocr", task: "ocr" },
    { ...child, stage: 18, parent_stage: 17, ml_backend_id: id(48) },
  ];
  const models = [
    { ...detector, supported_geometric_outputs: ["keypoint"] },
    {
      ...classify,
      resource_profile: { batchable: false },
      output_attribute_types: ["score"],
      supported_inputs: ["full_image"],
    },
    { id: "ocr", task: "ocr", output_attribute_types: ["text"] },
  ];
  const result = await load(
    pipeline(plan, pid),
    reader({
      [detail]: { ...saved, stages },
      [services]: [{ ...service, health_meta: { capabilities: { models } } }],
    }),
  );
  assert.equal(fields(result.items[0]).快照估算队列, "GPU");
  const hints = (number) =>
    result.items
      .find((r) => fields(r).阶段号 === String(number))
      .facts.filter((f) => f.group === "检查提示")
      .map((f) => f.value)
      .join(" ");
  for (const problem of [/ROI/, /batchable=false/, /缺少 class/, /car_hue/])
    assert.match(hints(12), problem);
  for (const problem of [/不产出几何/, /drop_box/, /roi.pad/, /bbox_prompt/])
    assert.match(hints(14), problem);
  assert.match(hints(15), /三层/);
  assert.doesNotMatch(hints(15), /缺少 class/);
  assert.match(hints(18), /未启用.*父阶段 17 不存在/);
  const empty = await load(pipeline(plan, pid), reader({ [detail]: { ...saved, stages: [] } }));
  assert.equal(fields(empty.items[0]).快照估算队列, "GPU");
  assert.match(empty.items[0].values.state, /根阶段/);
});

const entry = {
  id: "builtin:abcd",
  name: "道路模型",
  model_id: detector.id,
  task: "detect",
  source: "builtin",
  publication: "builtin",
  model_variants: { size: "tiny", token: "LEAK" },
  capabilities: detector,
  operations: { preannotate: { allowed: true }, pipeline: { allowed: true } },
  placements: [{ registry_id: backend, name: "路侧", ready: true, params: { auth: "LEAK" } }],
};
test("全局管线只读目录投影；保留不透明游标，按服务、模型和变体匹配，不探测插件", async () => {
  const seen = [];
  const result = await load(
    pipeline(plan),
    reader({
      [detail]: { ...saved, stages: [root] },
      "/model-catalog": (q) => {
        assert.equal(q.get("source"), "builtin");
        seen.push(q.get("cursor"));
        return q.has("cursor")
          ? page([entry])
          : page(
              [{ ...entry, model_variants: { size: "large" }, capabilities: classify }],
              2,
              cursor,
            );
      },
    }),
  );
  assert.deepEqual(seen, [null, cursor]);
  assert.equal(fields(result.items[1]).模型ID, detector.id);
  assert.deepEqual(result.items[0].link, { kind: "preannotation", projectId: pid });
  clean(result);
});

test("项目入口展示持久设置、默认管线、服务快照与独立的池启用态；子页面拒绝失权或替换的服务", async () => {
  const hub = await load(projectAI(pid));
  const settings = fields(row(hub, "settings"));
  assert.equal(settings.启用AI, "否");
  assert.equal(settings.框阈值, "0");
  assert.equal(fields(row(hub, "primary")).主服务ID, backend);
  assert.deepEqual(row(hub, "plan").link, { kind: "pipeline", projectId: pid, id: plan });
  for (const kind of ["predictionJobs", "failures", "videoJobs"])
    assert.ok(hub.items.some((r) => r.link?.kind === kind && r.link.projectId === pid));
  const read = reader({
    [`${services}/available`]: {
      items: [
        { backend: { ...service, project_id: null }, enabled: true },
        { backend: { ...service, id: id(70) }, enabled: false },
      ],
    },
    [`${services}/${backend}`]: service,
    [`${services}/pools/available`]: {
      items: [
        {
          pool: {
            id: id(88),
            name: "A",
            enabled: true,
            member_count: 0,
            routing_generation: 0,
            legacy_instance_id: backend,
          },
          enabled: false,
        },
      ],
    },
  });
  const models = await load(row(hub, "services").link, read);
  assert.equal(models.items[1].link, undefined);
  const caps = await load(models.items[0].link, read);
  assert.equal(fields(caps.items[1]).可批量处理, "是");
  assert.equal(fields(caps.items[2]).单模型入口, "非整图源");
  const poolRoute = row(hub, "pools").link;
  const pools = await load(poolRoute, read);
  assert.equal(fields(pools.items[0]).项目启用, "否");
  assert.equal(fields(pools.items[0]).池启用, "是");
  assert.equal(fields(pools.items[0]).成员数, "0");
  assert.deepEqual(
    (await poolRoute.load(read, null, { ...actor, role: "super_admin" }, access)).items[0].link,
    { kind: "pool", id: id(88) },
  );
  for (const route of [poolRoute, models.items[0].link, row(hub, "scope").link]) {
    await assert.rejects(
      route.load(assert.fail, null, actor, { ...access, capabilities: [] }),
      /权限/,
    );
  }
  await assert.rejects(
    load(models.items[0].link, reader({ [`${services}/${backend}`]: { ...service, id: id(90) } })),
    /不符/,
  );
  clean([hub, models, caps, pools]);
});

test("当前项目发布可按名称分页检查并打开训练版本，内嵌管线按发布身份而非服务默认模型显示", async () => {
  const trained = {
    ...entry,
    id: `trained:${versionId}`,
    model_id: `trained:${versionId}`,
    source: "project_trained",
    project: { id: pid, name: "道路" },
    publication: "current",
    version_id: versionId,
    capabilities: { ...detector, id: `trained:${versionId}` },
    output_classes: ["vehicle"],
    placements: [{ ...entry.placements[0], deployment_id: id(75) }],
  };
  const release = {
    entry_id: trained.id,
    registry_id: backend,
    deployment_id: id(75),
    task: "detect",
    model_id: "project-release",
    generation: 0,
  };
  const result = {
    ...page([trained]),
    current_release: release,
    current_releases: { detect: release },
  };
  const projection = reader({
    [base]: { ...project, preannotate_pipeline: [{ ...root, model_id: "project-release" }] },
    [`${base}/model-catalog`]: result,
  });
  const hub = await load(projectAI(pid), projection);
  const graph = await load(row(hub, "embedded").link, projection);
  assert.deepEqual(graph.items[1].link, { kind: "trained", projectId: pid, id: versionId });
  assert.equal(fields(graph.items[1])["0 · vehicle"], "同名 → vehicle");
  const first = await load(row(hub, "catalog").link, projection);
  assert.equal(fields(first.items[0]).代次, "0");
  const current = first.choices[0].link.search.apply("道 + 路");
  const filtered = reader({
    [`${base}/model-catalog`]: (q) => {
      assert.equal(q.get("source"), "project_trained");
      assert.equal(q.get("status"), "current");
      assert.equal(q.get("q"), "道 + 路");
      assert.equal(q.get("cursor"), cursor);
      return result;
    },
  });
  assert.deepEqual((await load(current, filtered, cursor)).items[0].link, graph.items[1].link);
  await assert.rejects(
    load(
      current,
      reader({ [`${base}/model-catalog`]: page([{ ...trained, project: { id: id(9) } }]) }),
    ),
    /不符/,
  );
  clean([graph, first]);
});

test("批次区分未分派草稿、已激活、管理锁与未归批；只按需读取 pending 总数，翻页重新核对范围", async () => {
  const hub = await load(projectAI(pid));
  const draft = {
    project_id: pid,
    id: batchId,
    status: "draft",
    annotator_id: null,
    reviewer_id: null,
    name: "早班",
    display_id: "B1",
    total_tasks: 27,
    admin_locked: false,
  };
  const batchPath = `${base}/batches/${batchId}`;
  const task = {
    id: id(71),
    project_id: pid,
    batch_id: batchId,
    status: "pending",
    display_id: "T1",
    total_predictions: 0,
    file_url: "https://LEAK",
    file_name: "LEAK",
  };
  const read = reader({
    [`${base}/batches`]: (q) => {
      assert.equal(q.get("status"), "active,draft");
      return [
        draft,
        { ...draft, id: id(50), reviewer_id: uid },
        { ...draft, id: id(51), annotator_id: uid },
        { ...draft, id: id(52), status: "active", annotator_id: uid },
        { ...draft, id: id(53), admin_locked: true },
      ];
    },
    [batchPath]: draft,
    "/tasks": (q) => {
      assert.equal(q.get("project_id"), pid);
      assert.equal(q.get("status"), "pending");
      assert.equal(q.get("include_total"), "true");
      if (q.has("unbatched")) {
        assert.equal(q.get("unbatched"), "true");
        assert.equal(q.has("batch_id"), false);
        return page([]);
      }
      assert.equal(q.get("batch_id"), batchId);
      if (!q.has("cursor")) return page([task], 21, cursor);
      assert.equal(q.get("cursor"), cursor);
      return page([{ ...task, id: id(76) }], 21);
    },
  });
  const scopes = await load(row(hub, "scope").link, read);
  assert.deepEqual(
    scopes.items.map((r) => r.id),
    ["unbatched", batchId, id(52), id(53)],
  );
  assert.equal(row(scopes, "unbatched").values.pending, "0");
  assert.equal((await load(row(scopes, "unbatched").link, read)).total, 0);
  assert.equal(row(scopes, id(53)).link.kind, "batch");
  const route = row(scopes, batchId).link;
  const first = await load(route, read);
  assert.equal(first.total, 21);
  assert.equal(first.items[0].values.predictions, "0");
  assert.equal(first.nextCursor, cursor);
  assert.deepEqual((await load(route, read, first.nextCursor)).items[0].link, {
    kind: "task",
    projectId: pid,
    taskId: id(76),
  });
  for (const patch of [
    { annotator_id: uid },
    { admin_locked: true },
    { status: "reviewing" },
    { project_id: id(99) },
  ]) {
    await assert.rejects(
      load(route, reader({ [batchPath]: { ...draft, ...patch } }), cursor),
      /批次/,
    );
  }
  await assert.rejects(
    load(route, reader({ [batchPath]: draft, "/tasks": page([{ ...task, batch_id: null }]) })),
    /不符/,
  );
  clean(first);
});
