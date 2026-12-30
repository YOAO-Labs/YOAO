import assert from "node:assert/strict";
import test from "node:test";
import { readDesk } from "../src/features/collaboration.ts";
import { performance, services } from "../src/features/health.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const root = { role: "super_admin", edition: "team" };
const manager = { role: "project_admin", edition: "team" };
const first = "40000000-0000-4000-8000-000000000004";
const second = "50000000-0000-4000-8000-000000000005";
const third = "60000000-0000-4000-8000-000000000006";
const projectId = "20000000-0000-4000-8000-000000000002";
const poolId = "30000000-0000-4000-8000-000000000003";
const at = "2026-08-14T12:34:56.000Z";
const before = "2026-08-14T12:34:55.000Z";
const secret = "never-render-this";
const base = "/admin/ml-integrations/";
const costs = "/dashboard/admin/prediction-cost-stats?range=";
const denied = new HttpFailure(403, "权限已变化");

function responses(records) {
  return async (path, body) => {
    assert.equal(body, undefined);
    assert.ok(Object.hasOwn(records, path), `意外的请求：${path}`);
    const result = records[path];
    if (result instanceof Error) throw result;
    return result;
  };
}

async function panel(actor, name) {
  const menu = await performance().load(responses({}), null, actor);
  return menu.items.find((r) => r.values.name === name).link;
}

function fact(row, label) {
  return row.facts.find((f) => f.label === label)?.value;
}

function protectedData(content) {
  assert.doesNotMatch(
    JSON.stringify(content),
    /never-render-this|secret\.internal|\u001b|Authorization:|docker run/,
  );
}

const servicePath = "/admin/system-health";
const health = {
  status: "down",
  version: "1.8.2",
  components: [
    { name: "db", label: "PostgreSQL", status: "ok", latency_ms: 0 },
    {
      name: "minio",
      label: "MinIO",
      status: "down",
      detail: `trace at /tmp/${secret} Authorization: Bearer abc`,
    },
    { name: "celery", label: "Celery", status: "degraded", latency_ms: 1.27 },
    {
      name: "redis",
      label: "Redis",
      status: "down",
      detail: `connection timed out at secret.internal:4567`,
    },
  ],
  celery: {
    active_count: 2,
    queues: [{ name: "ml.cpu", length: 43, status: "degraded" }],
    workers: [
      { name: "celery@main", last_heartbeat_seconds_ago: 0, pool_max: 8, status: "ok" },
      {
        name: `worker\u001b[31m\n${secret}`,
        last_heartbeat_seconds_ago: null,
        pool_max: null,
        status: "degraded",
      },
    ],
  },
};

test("按严重程度查看基础服务，区分未知心跳与零延迟，异常只显示分类", async () => {
  const page = await services().load(responses({ [servicePath]: health }), null, {
    ...root,
    edition: "personal",
  });
  assert.deepEqual(
    page.items.slice(0, 4).map((r) => r.values.name),
    ["MinIO", "Redis", "Celery", "PostgreSQL"],
  );
  assert.match(page.summary, /不可用.*1\.8\.2.*2 个 Worker 响应.*接收于/);
  assert.equal(fact(page.items[1], "说明"), "连接超时");
  assert.equal(fact(page.items[3], "探测耗时"), "0 ms");
  assert.equal(fact(page.items[4], "积压任务"), "43 个任务");
  assert.equal(fact(page.items[5], "最近心跳"), "0 秒前");
  assert.equal(fact(page.items[5], "最大并发"), "8");
  assert.equal(fact(page.items[6], "最近心跳"), "未知");
  protectedData(page);
});

test("Celery 无响应不表示队列为零；响应缺项、状态非法及 403 不降级为空表", async () => {
  const celery = { workers: [], queues: [], active_count: 0 };
  const down = {
    ...health,
    celery,
    components: [
      { name: "celery", label: "Celery", status: "down", detail: "no workers responded" },
    ],
  };
  const load = (data) => services().load(responses({ [servicePath]: data }), null, root);
  const page = await load(down);
  assert.match(JSON.stringify(page), /积压数量未知/);
  assert.match(JSON.stringify(page), /未取得 Worker 心跳/);
  assert.doesNotMatch(JSON.stringify(page), /0 个 Worker|积压 0/);
  const empty = await load({ ...health, celery: { ...health.celery, queues: [] } });
  assert.match(JSON.stringify(empty), /未报告积压任务/);
  for (const data of [
    { ...health, status: "__proto__" },
    { ...health, celery: {} },
    { ...health, components: [] },
  ])
    await assert.rejects(load(data), /格式/);
  await assert.rejects(load(denied), { status: 403 });
});

test("各级页面按当前身份检查权限，不依赖上层菜单可见性", async () => {
  const blocked = async () => assert.fail("失权后不能发送请求");
  const menu = await performance().load(blocked, null, root);
  for (const role of ["employee", "viewer", "unknown"]) {
    for (const route of [performance(), services(), ...menu.items.map((item) => item.link)])
      await assert.rejects(route.load(blocked, null, { role, edition: "team" }), { status: 403 });
  }
  const allowed = await performance().load(blocked, null, manager);
  assert.deepEqual(
    allowed.items.map((row) => row.values.name),
    ["推理服务", "服务池拓扑"],
  );
  for (const route of [services(), ...menu.items.slice(2).map((row) => row.link)])
    await assert.rejects(route.load(blocked, null, manager), { status: 403 });
});

const member = {
  registry_id: first,
  name: "分割",
  traffic_state: "draining",
  weight: 7,
  state: "error",
  last_checked_at: at,
};
const pool = {
  id: poolId,
  name: "图像池",
  members: [member],
  member_count: 1,
  routable_instances: 0,
  enabled: true,
  status: "offline",
  status_reason_codes: ["1_draining"],
  routing_policy: "weighted",
  routing_generation: 2,
};
const topology = { pools: [pool], generated_at: at, router_mode: "observe" };
const gpuInfo = {
  device_name: "显卡 A",
  device_uuid: "GPU-ONE",
  uuid_source: "observed",
  physical_device_token: secret,
  memory_used_mb: 1900,
  total_memory_mb: 24000,
  process_memory_mb: 15,
  gpu_power_watts: 54.5,
  gpu_temperature_celsius: 47,
  gpu_utilization_percent: 0,
};
const meta = {
  gpu_info: gpuInfo,
  host: { container_cpu_percent: 0, container_memory_percent: 64.5 },
  model_version: "v2.5",
  loaded: false,
  pool: { loaded_keys: [secret] },
  video_pool: { current_size: 0 },
  compute: { configured_device: "cuda:0", effective_provider: "CPUExecutionProvider" },
  idle_unload_seconds: 900,
  last_request_age_seconds: 0,
  cache: { hit_rate: 0.875 },
  gpu_arbiter_probe: { challenge: secret },
  residency: { state: "resident", identity: { audience: secret } },
};
const backend = {
  id: first,
  name: "分割",
  state: "connected",
  last_checked_at: at,
  health_meta: meta,
  gpu_resource_id: "east/index:0",
  extra_params: { credentials: secret },
  url: "https://secret.internal/path",
  auth_method: "token",
};
const card = {
  node_id: "east",
  gpu_resource_id: "east/index:0",
  physical_device_token: secret,
  status: "warning",
  claimed_budget_mb: 4200,
  allocatable_mb: 6000,
  claimed_backend_count: 1,
  desired_mode: "observe",
  effective_mode: "off",
  rollout: { dispatch_blocked: true, blocked_reason: `docker run ${secret}` },
  runtime: {
    status: "unavailable",
    ready: false,
    reason: "gpu_arbiter_observation_timeout",
    backend_count: 2,
    active_backend_count: 1,
    lease_count: null,
    committed_mb: null,
  },
  diagnostics: [{ level: "warning", code: "gpu_config_invalid", message: secret }],
};
const gpu = {
  resources: [card, { ...card, node_id: "west", gpu_resource_id: "west/index:0" }],
  diagnostics: [
    {
      level: "critical",
      code: "gpu_arbiter_runtime_not_ready",
      message: secret,
      backend_id: first,
    },
  ],
  runtime_ready: false,
  global_desired_mode: "observe",
};
const samples = (items, configuration = gpu) =>
  responses({ [base + "all"]: { items }, [base + "gpu-resources"]: configuration });

test("项目管理员只能读取角色裁剪的注册表与拓扑，忽略误发的超管字段", async () => {
  const actor = { ...manager, edition: "personal" };
  const service = await panel(root, "推理服务");
  const page = await service.load(responses({ [base + "all"]: { items: [backend] } }), null, actor);
  assert.equal(fact(page.items[0], "最近检查"), at);
  assert.equal(fact(page.items[0], "注册状态"), "已连接");
  assert.equal(fact(page.items[0], "容器内存"), undefined);
  assert.doesNotMatch(JSON.stringify(page), /east|CUDA|v2\.5|GPU-ONE/);
  protectedData(page);
  const route = await panel(actor, "服务池拓扑");
  const read = responses({ [base + "topology"]: topology });
  const trimmed = await route.load(read, null, actor);
  const row = trimmed.items[0];
  assert.deepEqual(row.link, { kind: "pool", id: poolId });
  assert.equal(fact(row, "接流状态"), "停流中");
  assert.equal(fact(row, "权重"), undefined);
  assert.equal(fact(row, "状态原因码"), undefined);
  const full = await route.load(read, null, root);
  assert.equal(fact(full.items[0], "状态原因码"), "1_draining");
  assert.equal(fact(full.items[0], "权重"), "7");
  await assert.rejects(
    route.load(
      responses({ [base + "topology"]: { ...topology, pools: [{ ...pool, member_count: 0 }] } }),
      null,
      actor,
    ),
    /格式/,
  );
});

test("保留容器、装载、缓存和仲裁快照；同一设备取最新已连接来源，节点筛选重新鉴权", async () => {
  const older = {
    ...backend,
    id: second,
    name: "检测",
    last_checked_at: before,
    health_meta: { gpu_info: { ...gpuInfo, device_uuid: "GPU-one", memory_used_mb: 7000 } },
  };
  const offline = {
    ...older,
    id: third,
    state: "error",
    name: `docker run ${secret}`,
    gpu_resource_id: null,
  };
  const read = samples([older, backend, offline]);
  const menu = await readDesk(read, root, performance());
  const resources = menu.items.find((r) => r.values.name === "推理服务").link;
  const page = await readDesk(read, root, resources, menu);
  assert.match(page.summary, /已连接 2 \/ 3.*物理 GPU 1 张.*非实时/);
  const row = page.items.find((r) => r.id === first);
  assert.deepEqual(row.link, { kind: "instance", id: first });
  assert.equal(row.values.status, "已回退 CPU");
  assert.equal(fact(row, "容器 CPU"), "0%");
  assert.equal(fact(row, "容器内存"), "64.5%");
  assert.equal(fact(row, "命中率"), "87.5%");
  assert.equal(fact(row, "模型已装载"), "是");
  assert.equal(fact(row, "最近请求"), "0 秒前");
  assert.equal(fact(row, "进程显存"), "15 MiB");
  const devices = page.items.filter((r) => r.values.kind === "整卡");
  assert.equal(devices.length, 1);
  assert.equal(fact(devices[0], "读数来源"), "分割");
  assert.equal(fact(devices[0], "功耗"), "54.5 W");
  assert.equal(fact(devices[0], "利用率"), "0%");
  assert.equal(fact(devices[0], "总显存"), "24000 MiB");
  const claim = page.items.find((r) => r.values.name === "east/index:0");
  assert.equal(fact(claim, "总申报预算"), "4200 MB");
  assert.equal(fact(claim, "租约数"), "未上报");
  protectedData(page);
  const west = page.choices.find((c) => c.label === "west").link;
  const filtered = await readDesk(read, root, west, page.parent);
  assert.equal(filtered.parent, menu);
  assert.ok(!filtered.items.some((r) => r.id === first));
  await assert.rejects(west.load(responses({}), null, manager), { status: 403 });
  await assert.rejects(
    west.load(samples([backend], { ...gpu, resources: [card] }), null, root),
    /不可见/,
  );
});

test("MIG 不合计显存和板卡功耗，未知父卡、配置选择器和主机冲突不冒充物理 GPU", async () => {
  const route = await panel(root, "推理服务");
  const withGpu = (id, patch, claim = null) => ({
    ...backend,
    id,
    gpu_resource_id: claim,
    health_meta: { gpu_info: { ...gpuInfo, ...patch } },
  });
  const page = await route.load(
    samples([
      withGpu(first, { mig_uuid: "MIG-A" }),
      withGpu(second, { mig_uuid: "MIG-B" }),
      withGpu(third, { device_uuid: "MIG-C" }),
    ]),
    null,
    root,
  );
  assert.match(page.summary, /物理 GPU 1 张/);
  const slices = page.items.filter((r) => r.values.kind === "MIG 分区");
  assert.equal(slices.length, 3);
  assert.ok(slices.every((r) => fact(r, "功耗") === undefined && fact(r, "温度") === undefined));
  assert.match(JSON.stringify(slices), /父卡未上报/);
  const conflict = await route.load(
    samples([
      withGpu(first, {}, "east/index:0"),
      withGpu(second, {}, "west/index:0"),
      withGpu(third, {
        device_uuid: "GPU-TWO",
        uuid_source: null,
        physical_device_token: "GPU-TWO",
      }),
    ]),
    null,
    root,
  );
  assert.match(conflict.summary, /物理 GPU 0 张/);
  assert.match(JSON.stringify(conflict), /标识冲突/);
  assert.match(JSON.stringify(conflict), /缺少可确认的设备标识/);
  assert.equal(
    fact(
      conflict.items.find((r) => r.id === first),
      "已用显存",
    ),
    "1900 MiB",
  );
});

test("注册表 503 不能误报零实例；保留独立 GPU 配置，同时不可用时不暴露诊断", async () => {
  const route = await panel(root, "推理服务");
  const outage = new HttpFailure(503, secret);
  const read = (config) => responses({ [base + "all"]: outage, [base + "gpu-resources"]: config });
  const partial = await route.load(read(gpu), null, root);
  assert.match(partial.summary, /注册表.*503/);
  assert.match(partial.counts, /配置节点 2 台/);
  assert.doesNotMatch(partial.summary, /已连接 0/);
  const down = await route.load(read(outage), null, root);
  assert.match(down.summary, /快照不可用/);
  assert.match(JSON.stringify(down), /节点与设备数量未知/);
  assert.doesNotMatch(JSON.stringify(down), /never-render-this/);
  await assert.rejects(route.load(read(denied), null, root), { status: 403 });
});

test("GPU 503 显式保留独立检查读数，403 与非法、重复、不匹配的身份失败", async () => {
  const route = await panel(root, "推理服务");
  const page = await route.load(samples([backend], new HttpFailure(503, "不可用")), null, root);
  assert.match(page.counts, /503.*节点数未知/);
  assert.equal(
    fact(
      page.items.find((r) => r.id === first),
      "容器内存",
    ),
    "64.5%",
  );
  await assert.rejects(route.load(samples([backend], denied), null, root), { status: 403 });
  await assert.rejects(route.load(samples([{ ...backend, id: "../bad" }]), null, root), /ID 无效/);
  await assert.rejects(route.load(samples([backend, backend]), null, root), /重复/);
  await assert.rejects(
    route.load(
      samples([
        { ...backend, health_meta: { residency: { identity: { backend_registry_id: second } } } },
      ]),
      null,
      root,
    ),
    /实例不符/,
  );
  await assert.rejects(
    route.load(
      samples([backend], { ...gpu, resources: [{ ...card, node_id: "south" }] }),
      null,
      root,
    ),
    /节点不符/,
  );
  await assert.rejects(
    route.load(
      samples([{ ...backend, health_meta: { host: { container_cpu_percent: secret } } }]),
      null,
      root,
    ),
    /格式/,
  );
});

test("路由观测标出过期来源，不把未知执行数、缺失 P95 与真实零混淆", async () => {
  const route = await panel(root, "路由观测");
  const data = {
    observed_at: at,
    partial: true,
    partial_reason: `Authorization: ${secret}`,
    router_mode: "observe",
    sources: [
      { name: "router_ledger", stale: true, error: "routing_owner_unavailable" },
      { name: "health", updated_at: before, stale: false },
    ],
    pools: [
      {
        ...pool,
        members: [
          {
            ...member,
            registry_state: "connected",
            health_fresh: false,
            route_inflight: null,
            circuit_open: false,
            p95_ms: null,
            selection_count_window: 0,
            error_rate: 0,
          },
        ],
      },
    ],
  };
  const page = await route.load(responses({ [base + "runtime-snapshot"]: data }), null, root);
  assert.match(page.summary, /部分来源已过期/);
  assert.equal(fact(page.items[0], "原因码"), "routing_owner_unavailable");
  const row = page.items.at(-1);
  assert.equal(row.values.status, "已过期");
  assert.equal(fact(row, "窗口选择次数"), "0");
  assert.equal(fact(row, "在途执行"), "未知");
  assert.equal(fact(row, "错误率"), "0%");
  assert.equal(fact(row, "P95 耗时"), "未上报");
  protectedData(page);
});

test("项目绑定核对项目身份且不展示端点、存储、诊断；受限凭据的 403 原样传递", async () => {
  const route = await panel(root, "项目绑定");
  const data = (id) => ({
    total_backends: 3,
    connected_backends: 1,
    storage: { path: secret },
    projects: [
      {
        project_id: projectId,
        project_name: "苹果",
        backends: [{ ...backend, project_id: id, error_message: secret }],
      },
    ],
  });
  const load = (value) => route.load(responses({ [base + "overview"]: value }), null, root);
  const page = await load(data(projectId));
  assert.deepEqual(page.items[0].link, { kind: "project", projectId });
  assert.equal(fact(page.items[0], "实例 ID"), first);
  protectedData(page);
  await assert.rejects(load(data(second)), /所属项目不符/);
  await assert.rejects(load(denied), { status: 403 });
});

test("推理耗时区分平台分位数与实例平均值，拒绝错位窗口，切换周期重新鉴权", async () => {
  const route = await panel(root, "推理耗时");
  const data = {
    range: "7d",
    total_predictions: 6,
    failed_predictions: 2,
    failure_rate: 0.25,
    p95_inference_time_ms: 114.5,
    by_backend: [
      {
        backend_id: first,
        backend_name: "分割",
        predictions: 6,
        failures: 2,
        avg_inference_time_ms: 78,
      },
    ],
  };
  const page = await route.load(responses({ [costs + "7d"]: data }), null, root);
  assert.equal(fact(page.items[0], "失败率"), "25%");
  assert.equal(fact(page.items[0], "P95"), "114.5 ms");
  assert.equal(fact(page.items[1], "平均耗时"), "78 ms");
  const month = page.choices.find((c) => c.label === "近 30 天").link;
  await assert.rejects(month.load(responses({}), null, manager), { status: 403 });
  await assert.rejects(month.load(responses({ [costs + "30d"]: data }), null, root), /格式/);
  const empty = await month.load(
    responses({
      [costs + "30d"]: {
        range: "30d",
        total_predictions: 0,
        failed_predictions: 0,
        by_backend: [],
      },
    }),
    null,
    root,
  );
  assert.match(empty.summary, /无法区分空数据与统计失败/);
  assert.equal(fact(empty.items[0], "失败率"), "未知");
});
