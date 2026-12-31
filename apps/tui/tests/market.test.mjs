import assert from "node:assert/strict";
import test from "node:test";
import { instance, market, pool } from "../src/features/market.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const uid = "10000000-0000-4000-8000-000000000001";
const projectId = "20000000-0000-4000-8000-000000000002";
const versionId = "30000000-0000-4000-8000-000000000003";
const registryId = "40000000-0000-4000-8000-000000000004";
const poolId = "50000000-0000-4000-8000-000000000005";
const other = "60000000-0000-4000-8000-000000000006";
const admin = { id: uid, role: "super_admin", edition: "team" };
const manager = { ...admin, role: "project_admin" };
const employee = { ...admin, role: "employee" };
const access = { projectId, isManager: true, capabilities: ["project.manage"] };
const stamp = "2026-08-14T12:34:56.000Z";
const gpuId = "gpu-node-a/index:0";
const base = "/admin/ml-integrations/";
const secret = "never-render-this";
const address = `https://${secret}.invalid`;
const protocol = {
  version: "v2",
  tasks: [
    {
      id: "detect",
      label: "目标检测",
      summary: "查找目标",
      default_geometry: ["bbox"],
      default_modalities: ["image"],
      typical_models: ["yolo"],
      protocol_notes: "使用 xyxy",
      suggested_backends: [{ name: "检测器", summary: "适用于图像", repo_url: address }],
    },
  ],
  geometries: [{ id: "bbox", label: "矩形" }],
  modalities: [{ id: "image", label: "图像" }],
  infras: [],
};
const project = { id: projectId, name: "果园" };
const capability = {
  id: "yolo",
  display_name: "果实检测",
  task: "detect",
  is_interactive: false,
  supported_geometric_outputs: ["bbox"],
  params: { password: secret },
  resource_profile: { raw: secret },
};
const entry = {
  id: `trained:${versionId}`,
  name: "果实检测",
  model_id: `trained:${versionId}`,
  task: "detect",
  source: "project_trained",
  version_id: versionId,
  project,
  model_variants: { size: "tiny", api_key: secret },
  framework: "torch",
  media_type: "image",
  publication: "current",
  output_classes: ["梨", "苹果"],
  class_metadata: { class_source: "training_config", verification_status: "uninspected" },
  capabilities: capability,
  placements: [
    {
      registry_id: registryId,
      pool_id: poolId,
      deployment_id: other,
      name: "检测器",
      ready: false,
      reason: `模型不可用 token=${secret}`,
      params: { secret },
    },
  ],
  operations: {
    view: { allowed: true },
    preannotate: {
      allowed: false,
      reason_code: "service_unavailable",
      reason: `暂不可用 ${address}`,
    },
    pipeline: { allowed: true },
  },
};
const page = {
  items: [entry],
  projects: [project],
  task_counts: { detect: 1 },
  total: 1,
  next_cursor: null,
  has_more: false,
};
const member = {
  registry_id: registryId,
  name: "检测器",
  traffic_state: "active",
  weight: 9,
  state: "connected",
  gpu_resource_id: gpuId,
  last_checked_at: stamp,
};
const servicePool = {
  id: poolId,
  name: "推理池",
  routing_policy: "smooth_weighted_round_robin",
  routing_generation: 12,
  enabled: true,
  member_count: 1,
  routable_instances: 0,
  members: [member],
  status: "offline",
  status_reason_codes: ["1_health_stale"],
  capability_fingerprint: "pool-fp",
};
const topology = { router_mode: "off", generated_at: stamp, pools: [servicePool] };
const backend = {
  id: registryId,
  name: "检测器",
  state: "connected",
  is_interactive: false,
  url: address,
  extra_params: { secret },
  auth_method: "token",
  source_project_id: "",
  source_project_name: "",
  gpu_resource_id: gpuId,
  vram_budget_mb: 100,
  eviction_priority: 0,
  last_checked_at: stamp,
  health_meta: {
    capabilities: { protocol_version: "v2", models: [capability] },
    compute: {
      configured_device: "cuda:0",
      effective_device: "cpu",
      cpu_fallback_supported: false,
    },
    gpu_info: {
      device_name: "卡 A",
      process_memory_mb: 0,
      memory_used_mb: 902,
      gpu_utilization_percent: 0,
      physical_device_token: secret,
    },
    cache: { hit_rate: 0 },
    residency: {
      state: "unloaded",
      gpu_loaded: false,
      builders: 0,
      borrowers: 0,
      identity: { audience: secret },
    },
  },
};
const registry = {
  all: { items: [backend] },
  topology,
  "primary-pool-project-counts": { counts: { [poolId]: 2 } },
};
const snapshot = {
  observed_at: stamp,
  router_mode: "off",
  partial: true,
  partial_reason: "1/2 sources stale: router_ledger",
  sources: [{ name: "router_ledger", stale: true, error: "routing_owner_unavailable" }],
  pools: [
    {
      ...servicePool,
      members: [
        {
          ...member,
          health_fresh: false,
          registry_state: "connected",
          route_inflight: null,
          circuit_open: false,
          selection_count_window: 0,
          p95_ms: 1.75,
          error_rate: 0,
        },
      ],
    },
  ],
};
const card = {
  gpu_resource_id: gpuId,
  node_id: "gpu-node-a",
  physical_device_token: secret,
  allocatable_mb: 4096,
  claimed_backend_count: 2,
  claimed_budget_mb: 1400,
  status: "critical",
  desired_mode: "enforce",
  effective_mode: "observe",
  rollout: {
    enabled: true,
    dispatch_blocked: true,
    state: "blocked",
    effective_mode: "observe",
    blocked_reason: "not_ready",
  },
  runtime: {
    status: "not_ready",
    reason: "missing",
    ready: false,
    committed_mb: 0,
    backend_count: 2,
    active_backend_count: 0,
    membership_state_counts: { active: 0 },
    allocation_state_counts: {},
    lease_count: null,
    card_queue_count: 0,
    backend_queue_count: null,
    transition_present: false,
  },
};
const resources = {
  global_desired_mode: "observe",
  rollout_enabled: true,
  runtime_ready: false,
  enforce_runtime_ready: false,
  observe_runtime_ready: true,
  resources: [card],
  diagnostics: [
    {
      level: "warning",
      code: "not_ready",
      resource_id: gpuId,
      backend_id: registryId,
      message: `错误 10.2.3.4:8000 bearer ${secret}`,
    },
  ],
};

function readOnly(routes) {
  return async (...args) => {
    assert.equal(args.length, 1, "只允许 GET，不允许探测或写操作");
    const url = new URL(args[0], "https://platform.invalid");
    const path = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : url.pathname;
    assert.ok(Object.hasOwn(routes, path), `意外请求 ${path}`);
    const result = routes[path];
    return typeof result === "function" ? result(url.searchParams) : result;
  };
}
function row(data, id) {
  const found = data.items.find((r) => r.id === id);
  assert.ok(found, `missing ${id}`);
  return found;
}
function field(row, label) {
  const item = row.facts.find((f) => f.label === label);
  assert.ok(item, `missing ${label}`);
  return item.value;
}
async function panel(id, actor = admin) {
  const data = await market().load(readOnly({}), null, actor);
  return row(data, id).link;
}
async function denied(route, actor) {
  let requests = 0;
  await assert.rejects(
    route.load(
      async () => {
        requests++;
      },
      null,
      actor,
    ),
    { status: 403 },
  );
  assert.equal(requests, 0);
}
function clean(data) {
  assert.doesNotMatch(JSON.stringify(data), /never-render-this|10\.2\.3\.4|https?:\/\/|\u001b/);
}

test("管理权限在每个链接重验，项目管理员不能从缓存路由读取超管观测", async () => {
  const visible = await market().load(readOnly({}), null, manager);
  const privileged = [
    "gpu",
    "readiness",
    "impact",
    "runtime",
    "issues",
    "installations",
    "operations",
  ];
  for (const key of privileged) {
    assert.equal(
      visible.items.some((item) => item.id === key),
      false,
    );
    await denied(await panel(key), manager);
  }
  for (const route of [
    market(),
    ...visible.items.map((r) => r.link),
    instance(registryId),
    pool(poolId),
  ])
    await denied(route, employee);
  for (const detail of [
    await instance(registryId).load(readOnly(registry), null, admin),
    await pool(poolId).load(readOnly(registry), null, admin),
  ]) {
    for (const item of detail.items) if (item.link?.load) await denied(item.link, manager);
  }
  for (const route of [instance("../health"), pool("not-a-uuid")])
    await assert.rejects(route.load(readOnly({}), null, admin), /ID 无效/);
  await assert.rejects(instance(other).load(readOnly(registry), null, manager), /已不可见/);
  await assert.rejects(pool(other).load(readOnly(registry), null, manager), /已不可见/);
});

test("协议按任务关联型号，项目、状态、来源及搜索随不透明游标传递，重新进入型号不串页", async () => {
  const cursor = "x+?/= %猫";
  const initial = { "/ml-capabilities/protocol": protocol, "/model-catalog": page };
  const tasks = await (await panel("protocol", manager)).search
    .apply("yolo")
    .load(readOnly(initial), null, manager);
  assert.equal(row(tasks, "detect").values.outputs, "矩形");
  assert.equal(row(tasks, "detect").values.count, "1");
  clean(tasks);
  let route = row(tasks, "detect").link;
  for (const label of ["项目训练", "发布状态 · 当前发布", "项目 · 果园"]) {
    const data = await route.load(readOnly(initial), null, manager);
    route = data.choices.find((c) => c.label === label).link;
  }
  route = route.search.apply("果实 & tiny");
  await denied(route, manager);
  await assert.rejects(route.load(readOnly({}), null, manager, { ...access, projectId: other }), {
    status: 403,
  });
  const catalogRead = readOnly({
    ...initial,
    "/model-catalog": (query) => {
      assert.equal(query.get("project_id"), projectId);
      assert.equal(query.get("source"), "project_trained");
      assert.equal(query.get("status"), "current");
      assert.equal(query.get("task"), "detect");
      assert.equal(query.get("q"), "果实 & tiny");
      if (!query.has("cursor")) return { ...page, total: 21, next_cursor: cursor, has_more: true };
      assert.equal(query.get("cursor"), cursor);
      return { ...page, total: null };
    },
  });
  const first = await route.load(catalogRead, null, manager, access);
  assert.equal(first.total, 21);
  assert.equal(first.nextCursor, cursor);
  const second = await route.load(catalogRead, first.nextCursor, manager, access);
  assert.equal(second.total, null);
  const listed = row(second, entry.id);
  assert.equal(listed.values.spec, "tiny");
  assert.equal(field(listed, "类别"), "梨、苹果");
  assert.equal(field(listed, "核验"), "待核验");
  assert.match(listed.values.status, /暂不可用/);
  const details = await listed.link.load(catalogRead, null, manager, access);
  assert.deepEqual(row(details, "version").link, { kind: "trained", projectId, id: versionId });
  assert.deepEqual(row(details, "deployment:0").link, { kind: "instance", id: registryId });
  assert.deepEqual(row(details, `pool:${poolId}`).link, { kind: "pool", id: poolId });
  assert.equal(
    details.items.some((item) => item.link?.kind === "preannotation"),
    false,
  );
  clean(second);
  clean(details);
  const empty = readOnly({ ...initial, "/model-catalog": { ...page, items: [] } });
  await assert.rejects(listed.link.load(empty, null, manager, access), /找不到/);
  const foreign = readOnly({
    ...initial,
    "/model-catalog": { ...page, items: [{ ...entry, project: { ...project, id: other } }] },
  });
  await assert.rejects(route.load(foreign, null, manager, access), /不属于当前项目/);
});

test("内置规格保持不透明目录标识，已部署不等于已获项目使用权限", async () => {
  const builtin = {
    ...entry,
    id: `builtin:${"a".repeat(64)}`,
    model_id: "yolo",
    source: "builtin",
    project: null,
    version_id: null,
    publication: "builtin",
    placements: [{ registry_id: registryId, ready: true, name: "检测器" }],
    operations: { preannotate: { allowed: false, reason: "请选择项目" } },
  };
  const read = readOnly({
    "/ml-capabilities/protocol": protocol,
    "/model-catalog": { ...page, items: [builtin] },
  });
  const data = await (await panel("catalog")).load(read, null, admin);
  assert.equal(row(data, builtin.id).values.status, "请选择项目");
  const detail = await row(data, builtin.id).link.load(read, null, admin);
  assert.equal(field(row(detail, "deployment:0"), "部署就绪"), "是");
  assert.equal(
    detail.items.some((item) => item.link?.kind === "trained"),
    false,
  );
});

test("主池绑定数与推导关联分开，项目经理仅查看公开成员信息，统计拒绝不伪装成零", async () => {
  const list = await (await panel("pools", manager)).load(readOnly(registry), null, manager);
  assert.equal(row(list, poolId).values.primary, "2");
  assert.deepEqual(row(list, poolId).link, { kind: "pool", id: poolId });
  const managerPool = await pool(poolId).load(
    readOnly({
      ...registry,
      "primary-pool-project-counts": () => {
        throw new HttpFailure(403, "denied");
      },
    }),
    null,
    manager,
  );
  assert.equal(field(row(managerPool, "pool"), "可见主池绑定项目数"), "无统计权限");
  assert.deepEqual(row(managerPool, registryId).link, { kind: "instance", id: registryId });
  const publicInstance = await instance(registryId).load(readOnly(registry), null, manager);
  assert.equal(field(row(publicInstance, "model:0"), "任务"), "detect");
  assert.deepEqual(row(publicInstance, poolId).link, { kind: "pool", id: poolId });
  assert.doesNotMatch(
    JSON.stringify([managerPool, publicInstance]),
    /gpu-node|smooth_weighted|pool-fp|1_health_stale|显存|权重|熔断/,
  );
  const zero = await pool(poolId).load(
    readOnly({ ...registry, "primary-pool-project-counts": { counts: {} } }),
    null,
    admin,
  );
  assert.equal(field(row(zero, "pool"), "可见主池绑定项目数"), "0");
  const overview = {
    total_backends: 1,
    connected_backends: 1,
    storage: { raw: secret },
    projects: [
      {
        project_id: projectId,
        project_name: "果园",
        backends: [{ ...backend, project_id: projectId }],
      },
      { project_id: other, project_name: "未关联", backends: [] },
    ],
  };
  const links = row(zero, "impact").link;
  const result = await links.load(readOnly({ overview, topology }), null, admin);
  assert.equal(result.items.length, 1);
  assert.equal(row(result, projectId).values.status, "池内无可路由实例");
  assert.deepEqual(row(result, projectId).link, { kind: "project", projectId });
  const wrong = {
    ...overview,
    projects: [{ ...overview.projects[0], backends: [{ ...backend, project_id: other }] }],
  };
  await assert.rejects(
    links.load(readOnly({ overview: wrong, topology }), null, admin),
    /所属项目不符/,
  );
  clean([result, publicInstance]);
});

test("实例进程和物理卡不混算，过期快照保留 0、false、未知和原始指标", async () => {
  const detail = await instance(registryId).load(readOnly(registry), null, admin);
  assert.equal(field(row(detail, "compute"), "进程显存（MB）"), "0");
  assert.equal(field(row(detail, "compute"), "显存预算（MB）"), "100");
  assert.equal(field(row(detail, "card"), "已用显存（MB）"), "902");
  assert.equal(field(row(detail, "residency"), "GPU 已加载"), "否");
  const data = await row(detail, "gpu").link.load(
    readOnly({ "gpu-resources": resources }),
    null,
    admin,
  );
  assert.equal(field(row(data, "card:0"), "总申报预算（MB）"), "1400");
  assert.equal(field(row(data, "card:0"), "已承诺显存（MB）"), "0");
  assert.equal(field(row(data, "card:0"), "租约数"), "—");
  assert.deepEqual(row(data, "diag:0").link, { kind: "instance", id: registryId });
  const obs = await row(detail, "runtime").link.load(
    readOnly({ "runtime-snapshot": snapshot }),
    null,
    admin,
  );
  assert.match(obs.summary, /部分来源不可用/);
  const sample = row(obs, `${poolId}:${registryId}`);
  assert.match(sample.values.status, /过期/);
  assert.equal(field(sample, "快照时间"), stamp);
  assert.equal(field(sample, "P95（ms）"), "1.75");
  assert.equal(field(sample, "错误率"), "0");
  assert.equal(field(sample, "执行中"), "—");
  assert.equal(field(sample, "熔断提示"), "否");
  const issues = await (
    await panel("issues")
  ).load(
    readOnly({ topology, "runtime-snapshot": snapshot, "gpu-resources": resources }),
    null,
    admin,
  );
  assert.equal(row(issues, `pool_offline:service_pool:${poolId}`).values.status, "严重");
  assert.equal(row(issues, `gpu_critical:gpu_resource:${gpuId}`).values.status, "严重");
  assert.equal(row(issues, "router_ledger_unavailable:service_pool:_global").values.status, "告警");
  clean([detail, data, obs, issues]);
});

test("跨池实例的熔断与快照过期分别去重，按严重度列出各自影响的资源", async () => {
  const secondGpu = "gpu-node-b/index:1";
  const sample = { ...snapshot.pools[0].members[0], circuit_open: true };
  const another = { ...sample, gpu_resource_id: secondGpu };
  const second = { ...servicePool, id: other, status: "degraded" };
  const read = readOnly({
    topology: { ...topology, pools: [servicePool, second] },
    "runtime-snapshot": {
      ...snapshot,
      sources: [...snapshot.sources, { ...snapshot.sources[0], error: secret }],
      pools: [
        { ...servicePool, members: [sample] },
        { ...second, members: [another, another] },
      ],
    },
    "gpu-resources": {
      ...resources,
      resources: [
        card,
        card,
        { ...card, status: "blocker", gpu_resource_id: secondGpu },
        { ...card, status: "info" },
      ],
    },
  });
  const route = await panel("issues");
  const issues = await route.load(read, null, admin);
  assert.match(issues.counts, /诊断 7.*阻断 1.*严重 3.*告警 3.*提示 0/);
  assert.deepEqual(
    issues.items.map((item) => item.values.code),
    [
      "gpu_blocker",
      "circuit_open",
      "gpu_critical",
      "pool_offline",
      "health_stale",
      "pool_degraded",
      "router_ledger_unavailable",
    ],
  );
  const circuit = row(issues, `circuit_open:instance:${registryId}`);
  assert.deepEqual(circuit.link, { kind: "instance", id: registryId });
  assert.equal(circuit.values.impact, "2 / 1 / 2");
  assert.deepEqual(
    circuit.choices.filter((c) => c.link.kind === "pool").map((c) => c.link.id),
    [poolId, other],
  );
  assert.deepEqual(
    circuit.facts.filter((f) => f.label === "GPU 资源").map((f) => f.value),
    [gpuId, secondGpu],
  );
  assert.equal(row(issues, `health_stale:instance:${registryId}`).values.impact, "2 / 1 / 0");
  assert.equal(row(issues, `pool_offline:service_pool:${poolId}`).values.impact, "1 / 1 / 0");
  assert.equal(row(issues, `pool_degraded:service_pool:${other}`).values.impact, "1 / 0 / 0");
  assert.equal(
    row(issues, "router_ledger_unavailable:service_pool:_global").values.impact,
    "2 / 0 / 0",
  );
  const warnings = issues.choices.find((choice) => choice.label === "告警").link;
  const stale = await warnings.search.apply("  STALE ").load(read, null, admin);
  assert.deepEqual(
    stale.items.map((item) => item.values.code),
    ["health_stale"],
  );
  assert.equal(stale.counts, issues.counts);
  await denied(warnings, manager);
  const detail = await instance(registryId).load(readOnly(registry), null, admin);
  const single = await row(detail, "issues").link.load(read, null, admin);
  assert.deepEqual(
    single.items.map((item) => item.values.code),
    ["circuit_open", "pool_offline", "health_stale"],
  );
  assert.equal(row(single, circuit.id).values.impact, "2 / 1 / 2");
  const poolPage = await pool(poolId).load(readOnly(registry), null, admin);
  const scoped = await row(poolPage, "issues").link.load(read, null, admin);
  assert.deepEqual(
    scoped.items.map((item) => item.values.code),
    ["circuit_open", "pool_offline", "health_stale", "router_ledger_unavailable"],
  );
  clean([issues, stale, single, scoped]);
});

test("GPU authority downtime preserves independent pool alerts without disguising permission loss", async () => {
  const issues = await panel("issues");
  const failing = (status) =>
    readOnly({
      topology,
      "runtime-snapshot": snapshot,
      "gpu-resources": () => {
        throw new HttpFailure(status, secret);
      },
    });
  const result = await issues.load(failing(503), null, admin);
  assert.equal(row(result, `pool_offline:service_pool:${poolId}`).values.name, "服务池离线");
  assert.match(result.summary, /未包含物理 GPU.*HTTP 503/);
  assert.match(result.counts, /已知诊断 3.*阻断 0.*严重 1.*告警 2/);
  assert.equal(result.total, 3);
  const noOtherIssues = await issues.load(
    readOnly({
      topology: { ...topology, pools: [] },
      "runtime-snapshot": { ...snapshot, partial: false, sources: [], pools: [] },
      "gpu-resources": () => {
        throw new HttpFailure(503, secret);
      },
    }),
    null,
    admin,
  );
  assert.equal(noOtherIssues.total, 0);
  assert.match(noOtherIssues.empty, /部分来源不可用/);
  assert.match(noOtherIssues.summary, /HTTP 503/);
  clean(result);
  await assert.rejects(issues.load(failing(403), null, admin), { status: 403 });
  await assert.rejects((await panel("gpu")).load(failing(503), null, admin), {
    status: 503,
    message: /GPU.*503/,
  });
});

test("能力差异同时校验服务池和成员，检查不提交变更", async () => {
  const data = await pool(poolId).load(readOnly(registry), null, admin);
  const route = row(data, `drift:${registryId}`).link;
  const path = `service-pools/${poolId}/members/${registryId}/capability-drift`;
  const diff = {
    pool_id: poolId,
    registry_id: registryId,
    pool_enabled: true,
    member_state: "active",
    has_drift: true,
    differing_fields: ["models"],
    blocking_members: [other],
    can_accept: false,
  };
  const details = await route.load(readOnly({ [path]: diff }), null, admin);
  assert.equal(field(row(details, "drift"), "差异字段"), "models");
  assert.deepEqual(row(details, other).link, { kind: "instance", id: other });
  for (const patch of [{ registry_id: other }, { pool_id: other }])
    await assert.rejects(
      route.load(readOnly({ [path]: { ...diff, ...patch } }), null, admin),
      /不符/,
    );
});

test("只读就绪、安装与维护摘要不暴露检查原文、清单资源、执行器或作业日志", async () => {
  const checks = {
    gpu_arbiter_global_mode: "off",
    gpu_arbiter_rollout_enabled: false,
    items: [
      {
        registry_id: registryId,
        name: "检测器",
        ready: false,
        summary: "存在阻塞",
        gpu_arbiter_ready: null,
        checks: [
          {
            key: "storage_inputs",
            status: "warn",
            label: "临时存储",
            message: secret,
            remediation: secret,
          },
          { key: "container_health", status: "action_required", label: "连通性", message: secret },
          {
            key: "gpu_admission",
            status: "action_required",
            label: "GPU 准入",
            message: "调度未就绪",
          },
        ],
      },
    ],
  };
  const readiness = await (
    await panel("readiness")
  ).load(readOnly({ "inference-readiness": checks }), null, admin);
  assert.equal(field(row(readiness, registryId), "仲裁就绪"), "—");
  assert.equal(field(row(readiness, registryId), "说明"), "调度未就绪");
  const installation = {
    registry_id: registryId,
    installation: {
      installation_id: other,
      status: "disabled",
      execution_mode: "container",
      revision: 4,
      resource: { logical_device: "cuda:0" },
      manifest: {
        plugin_id: "detector",
        version: "1.3",
        capabilities: ["detection"],
        models: [capability],
        resource: { device: "cuda" },
        artifact: address,
        weight_plan: { weights: [{ auth_scope: secret }] },
        entrypoint: [secret],
      },
    },
  };
  const installs = await (
    await panel("installations")
  ).load(readOnly({ "plugins/installations": [installation] }), null, admin);
  assert.deepEqual(row(installs, other).link, { kind: "instance", id: registryId });
  assert.equal(field(row(installs, other), "安装状态"), "已停用");
  const managerStatus = {
    available: true,
    reason: null,
    deployment: secret,
    runner_id: secret,
    services: [{ provider: "yolo", can_maintain: false, reason: `服务锁定 ${address}` }],
    jobs: [
      {
        id: other,
        provider: "yolo",
        status: "interrupted",
        phase: "checking",
        created_at: stamp,
        updated_at: stamp,
        deployment: secret,
        events: [{ kind: "error", message: secret, at: stamp }],
        error: secret,
      },
    ],
  };
  const operations = await (
    await panel("operations")
  ).load(readOnly({ "/admin/ml-backend-operations/status": managerStatus }), null, admin);
  assert.equal(field(row(operations, other), "阶段"), "checking");
  assert.equal(field(row(operations, other), "更新时间"), stamp);
  assert.equal(row(operations, other).link, undefined);
  clean([operations, readiness, installs]);
});
