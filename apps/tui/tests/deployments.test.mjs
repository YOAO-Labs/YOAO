import assert from "node:assert/strict";
import test from "node:test";
import { deployers, remoteNodes } from "../src/features/deployments.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const root = { role: "super_admin", edition: "team" };
const manager = { role: "project_admin", edition: "team" };
const nodeId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const installId = "33333333-3333-4333-8333-333333333333";
const projectId = "44444444-4444-4444-8444-444444444444";
const other = "55555555-5555-4555-8555-555555555555";
const at = "2026-12-30T00:03:04.123+00:00";
const secret = "NEVER-RENDER-THIS";
const host = `${secret}.internal`;
const command = `ssh admin@${host} /opt/${secret}`;
const base = "/admin/plugin-deployments";
const remote = "/admin/remote-nodes";
const training = "/admin/training/nodes";
const failRead = () => assert.fail("无权时不应发出任何请求");
const forbidden = async (route) => {
  await assert.rejects(
    route.load(failRead, null, manager),
    (e) => e instanceof HttpFailure && e.status === 403,
  );
};

async function open(route, responses = {}, cursor = null, actor = root) {
  await forbidden(route);
  const pending = new Set(Object.keys(responses));
  const page = await route.load(
    async (path, ...extra) => {
      assert.deepEqual(extra, [], "不得发送请求体");
      assert.ok(pending.delete(path), `意料之外的请求：${path}`);
      return responses[path];
    },
    cursor,
    actor,
  );
  assert.deepEqual([...pending], []);
  assert.doesNotMatch(
    JSON.stringify(page),
    /NEVER-RENDER-THIS|\u001b|\\u001b|192\.168\.13\.10|\/opt\/|ssh admin|x-amz-/i,
  );
  return page;
}
function choice(page, label) {
  const result = page.choices.find((c) => c.label === label);
  assert.ok(result, `缺少选项：${label}`);
  return result.link;
}
async function section(route, label) {
  const page = await open(route);
  return page.items.find((row) => row.values.name === label).link;
}
function values(fields) {
  return Object.fromEntries(fields.map(({ label, value }) => [label, value]));
}
function detail(page) {
  return values(page.items.flatMap((row) => row.facts));
}

const ledger = {
  node_id: nodeId,
  deployment: "gpu-a",
  status: "active",
  hostname: host,
  created_at: at,
};
const heartbeat = {
  deployment: "gpu-a",
  node_id: nodeId,
  runner_id: "runner-a",
  transport: "http",
  online: true,
  available: true,
  requires_inspection: false,
  endpoint_host: host,
  hostname: host,
  host_arch: "aarch64",
  python_version: "3.11.8",
  last_seen_at: at,
  execution_modes: ["container"],
  docker_available: true,
  uv_available: false,
  build_enabled: true,
  supports_data_channels: true,
  allowed_ports: [9500, 9501],
  occupied_ports: [9500],
  free_ports: [9501],
  allowed_build_roots: [`/opt/${secret}`],
  allowed_image_hosts: [host],
  allowed_git_hosts: [host],
  docker_network: secret,
  available_gpus: [
    {
      gpu_resource_id: "gpu-a/GPU-0",
      physical_gpu_uuid: "GPU-0",
      name: "NVIDIA A100",
      memory_mb: 40960,
    },
  ],
  ssh_targets: [
    {
      installation_id: installId,
      remote_node_id: other,
      ssh_host: host,
      ssh_username: secret,
      expected_host_key_fingerprint: secret,
    },
  ],
  owned_installations: [installId],
  observed_containers: [
    {
      installation_id: installId,
      status: "running",
      running: true,
      host_boot_changed: true,
      logs: secret,
    },
  ],
};
const status = {
  available: true,
  requires_inspection: false,
  nodes: [heartbeat],
  queued_jobs_count: 1,
  running_jobs_count: 2,
  in_progress_jobs_count: 3,
  requires_inspection_jobs_count: 4,
  jobs: [{ logs: [secret] }],
  reason: command,
};
const historyPath = `${base}/jobs?deployment=gpu-a&limit=20&include_total=true`;
const job = {
  id: jobId,
  deployment: "gpu-a",
  action: "recover_inference_container",
  status: "interrupted",
  phase: "recovering",
  error: command,
  created_at: at,
  updated_at: at,
  requires_inspection: true,
  inspection_kind: "recovery_governance",
  waiting_for: ["docker", "nvidia_gpu"],
  blocker_code: "owner_node_mismatch",
  recovery_stage: "waiting_dependencies",
  attempt_count: 2,
  max_attempts: 5,
  catalog_id: "fruit",
  plugin_id: "yoao.fruit",
  installation_id: installId,
  endpoint_host: host,
  request_summary: { name: `fruit\x1b[31m ${secret}`, command, private_key: secret },
  operation_key: secret,
};
const jobs = { items: [job], has_more: false, total: 1 };

test("两种部署形态仅超级管理员可进入，拒绝和台账异常不降级为空列表", async () => {
  for (const route of [deployers(), remoteNodes()]) {
    assert.ok((await open(route, {}, null, { ...root, edition: "personal" })).items.length);
    for (const role of ["employee", "viewer", "unknown"])
      await assert.rejects(route.load(failRead, null, { ...root, role }), (e) => e.status === 403);
  }
  const runners = await section(deployers(), "部署节点");
  const denial = new HttpFailure(403, "无权读取台账");
  await assert.rejects(
    runners.load(
      async (path) => {
        if (path.endsWith("/nodes")) throw denial;
        return status;
      },
      null,
      root,
    ),
    (e) => e === denial,
  );
  await assert.rejects(
    runners.load(async (path) => (path.endsWith("/nodes") ? [] : { available: true }), null, root),
    /格式/,
  );
});

test("同一身份合并心跳与台账，资源、能力和队列统计不来自截断的近期任务", async () => {
  const runners = await section(deployers(), "部署节点");
  const responses = {
    [`${base}/status`]: status,
    [`${base}/nodes`]: [
      ledger,
      { ...ledger, node_id: other, deployment: "gpu-b", status: "revoked" },
    ],
  };
  const page = await open(runners, responses);
  assert.match(page.counts, /在线 1.*GPU 1.*排队 1.*执行 2.*进行中 3.*待核查任务 4/);
  assert.deepEqual(
    page.items.map((row) => row.values.name),
    ["gpu-a"],
  );
  const row = page.items[0];
  const info = values(row.facts);
  assert.equal(info["节点 ID"], nodeId);
  assert.equal(info["显存 (MB)"], "40960");
  assert.equal(info.可构建镜像, "是");
  assert.equal(info.可部署独立环境, "否");
  assert.equal(info.宿主机重启, "是");
  assert.equal(info.空闲端口数, "1");
  assert.equal(info.占用端口, "9500");
  assert.equal(info.空闲端口, "9501");
  assert.equal(info.远端节点, other);
  const revoked = await open(choice(page, "已吊销"), responses);
  assert.equal(revoked.items[0].values.status, "已吊销");
  const filtered = await open(runners.search.apply("RUNNER-A"), responses);
  assert.equal(filtered.items[0].id, row.id);
  const history = await open(row.link, { [historyPath]: jobs });
  assert.equal(history.items[0].id, jobId);
});

test("端口池区分上报、推算、空池和未上报，不将地址或无效端口当作可用资源", async () => {
  const route = await section(deployers(), "部署节点");
  const node = async (data) => {
    const page = await open(route, {
      [`${base}/status`]: { ...status, nodes: [{ ...heartbeat, ...data }] },
      [`${base}/nodes`]: [ledger],
    });
    const row = page.items[0];
    const info = values(row.facts);
    assert.equal(row.values.free, info.空闲端口数);
    return info;
  };
  const derived = await node({
    allowed_ports: [1, 9500, 9501, 9502, 9503, 65535],
    occupied_ports: [1, 9503],
    free_ports: undefined,
  });
  assert.equal(derived.允许端口数, "6");
  assert.equal(derived.占用端口数, "2");
  assert.equal(derived.占用端口, "1、9503");
  assert.equal(derived.空闲端口数, "4");
  assert.equal(derived.空闲端口, "9500–9502、65535");
  const full = await node({ free_ports: [] });
  assert.equal(full.空闲端口数, "0");
  assert.equal(full.空闲端口, "无");
  const missing = await node({ free_ports: undefined, occupied_ports: undefined });
  assert.equal(missing.占用端口, "—");
  assert.equal(missing.空闲端口, "—");
  assert.equal(missing.空闲端口数, "—");
  for (const invalid of [
    { allowed_ports: [0, 65536], free_ports: undefined },
    { occupied_ports: ["9500"] },
    { occupied_ports: [9500.5] },
    { free_ports: [9501, host] },
    { free_ports: [command] },
    { free_ports: "9501" },
  ])
    await assert.rejects(node(invalid), /端口格式不正确/);
});

test("心跳身份冲突不得合并或判作可部署；等待首个心跳不是零资源", async () => {
  const runners = await section(deployers(), "部署节点");
  const responses = {
    [`${base}/status`]: { ...status, nodes: [{ ...heartbeat, node_id: other }] },
    [`${base}/nodes`]: [ledger, { ...ledger, node_id: projectId, deployment: "gpu-z" }],
  };
  const page = await open(runners, responses);
  const conflict = await open(choice(page, "异常 / 待核查"), responses);
  assert.deepEqual(
    conflict.items.map((row) => row.values.status),
    ["身份冲突", "身份冲突"],
  );
  assert.equal(values(conflict.items[0].facts).可部署容器, "否");
  assert.equal(page.items[2].values.status, "等待接入");
  assert.equal(page.items[2].values.gpu, "—");
  await assert.rejects(
    runners.load(
      async (path) => (path.endsWith("/nodes") ? [{ ...ledger, deployment: "../bad" }] : status),
      null,
      root,
    ),
    /节点标识/,
  );
});

test("部署任务精确筛选沿用服务端游标，事件按时间线展示，不回显事件正文或原始诊断", async () => {
  const route = await section(deployers(), "部署任务");
  const loadFilter = async (link, params) =>
    open(link, { [`${base}/jobs?${params}limit=20&include_total=true`]: jobs });
  const initial = await loadFilter(route, "");
  const interrupted = await loadFilter(choice(initial, "已中断"), "status=interrupted&");
  const inspect = choice(interrupted, "仅待核查").search.apply("fruit");
  const params = "status=interrupted&requires_inspection=true&catalog_id=fruit&";
  const first = await open(inspect, {
    [`${base}/jobs?${params}limit=20&include_total=true`]: {
      items: [job],
      has_more: true,
      next_cursor: "p+2=",
      total: 25,
    },
  });
  assert.equal(first.total, 25);
  const second = await open(
    inspect,
    {
      [`${base}/jobs?${params}limit=20&cursor=p%2B2%3D&include_total=true`]: {
        ...jobs,
        total: null,
      },
    },
    first.nextCursor,
  );
  assert.equal(second.total, null);
  const selected = second.items[0];
  assert.match(values(selected.facts).阻塞原因, /归属节点/);
  const events = [
    { at, kind: "info", phase: "queued", message: secret },
    { at, kind: "error", phase: "recovering", message: command },
  ];
  const data = {
    ...job,
    events,
    logs: [{ line: secret }],
    result: {
      version: "1.2.3",
      installation_id: installId,
      endpoint_url: host,
      opaque: { secret },
      trial_ready: false,
    },
    project_authorization_scope: {
      target_project_ids: [projectId],
      items: [{ project_id: projectId, status: "failed", error: secret }],
    },
  };
  const page = await open(selected.link, { [`${base}/jobs/${jobId}`]: data });
  assert.deepEqual(
    page.items
      .filter((row) => row.values.group.startsWith("时间线"))
      .map((row) => row.values.value),
    [`${at} · 排队`, `${at} · 恢复`],
  );
  assert.equal(detail(page).项目, projectId);
  assert.equal(detail(page).试用就绪, "否");
  await assert.rejects(
    selected.link.load(async () => ({ ...data, id: other }), null, root),
    /不符/,
  );
  await assert.rejects(
    selected.link.load(async () => ({ ...data, events: {} }), null, root),
    /格式/,
  );
  await assert.rejects(
    route.load(async () => ({ ...jobs, has_more: true }), null, root),
    /格式/,
  );
  await assert.rejects(
    route.load(async () => ({ ...jobs, items: [{ ...job, id: "../status" }] }), null, root),
    /ID/,
  );
});

test("更新记录、停流与兼容性、项目启用及主池绑定分别呈现", async () => {
  const route = await section(deployers(), "插件更新状态");
  const update = {
    installation_id: installId,
    plugin_id: "yoao.fruit",
    execution_mode: "container",
    policy: "auto_compatible_idle",
    installed_version: "1.2.0",
    running_version: "1.1.0",
    upstream_available_version: "2.0.0",
    change_classification: "incompatible",
    update_available: true,
    compatible: false,
    blocked_reasons: ["上次更新回滚失败", command],
    requires_reconfirmation: true,
    traffic_halted: true,
    tracked_image_ref: host,
    tracked_source: { private_key: secret },
    last_check_error: command,
    ui_approval_diff: {
      permissions_expanded: true,
      missing_capabilities: ["ui_manifest_unverified", "proposal_v2"],
      expansion_reasons: ["新增工作台写入提案方法", command],
      compatibility_errors: ["目标宿主不支持该协议版本", command],
      panels_added: [{ id: "preview", title: secret }],
    },
    last_result: {
      job_id: jobId,
      status: "rollback_failed_halted",
      at,
      message: command,
      previous_installation_id: installId,
    },
  };
  const response = { [`${base}/updates/status`]: { items: [update], checked_at: at } };
  const index = await open(route, response);
  const halted = await open(choice(index, "已停流"), response);
  assert.equal(halted.items[0].values.change, "需人工核准");
  const page = await open(halted.items[0].link, response);
  const pageFields = page.items.flatMap((row) => row.facts);
  assert.equal(detail(page).UI声明核验, "候选 UI 声明尚未核实，已暂停自动升级");
  assert.equal(detail(page).缺失能力, "proposal_v2");
  assert.ok(
    pageFields.some((f) => f.label === "权限扩大原因" && f.value === "新增工作台写入提案方法"),
  );
  assert.ok(
    pageFields.some((f) => f.label === "兼容异常" && f.value === "目标宿主不支持该协议版本"),
  );
  assert.equal(detail(page).新增面板, "preview");
  assert.equal(detail(page).结果, "回滚失败，已停流");
  assert.equal(detail(page).运行中, "1.1.0");
  await forbidden(choice(page, "上次更新任务"));
  const bindings = choice(page, "项目绑定");
  const bound = await open(bindings, {
    [`${base}/updates/${installId}/bindings`]: {
      enabled: [projectId],
      primary: [projectId, other],
      unknown: [secret],
    },
  });
  assert.deepEqual(
    bound.items.map((row) => [row.values.enabled, row.values.primary]),
    [
      ["是", "是"],
      ["否", "是"],
    ],
  );
  assert.deepEqual(bound.items[0].link, { kind: "project", projectId });
  await assert.rejects(
    bindings.load(async () => ({ enabled: [projectId] }), null, root),
    /格式/,
  );
  await assert.rejects(
    halted.items[0].link.load(
      async () => ({ items: [{ ...update, installation_id: other }] }),
      null,
      root,
    ),
    /已变化/,
  );
});

const node = {
  id: nodeId,
  name: "训练集群甲",
  status: "fingerprint_mismatch",
  remote_cleanup_status: "failed",
  remote_cleanup_error: command,
  key_generation: 3,
  has_private_key: true,
  ssh_host: host,
  ssh_username: secret,
  ssh_public_key: secret,
  host_key_fingerprint: secret,
  last_observed_fingerprint: `other-${secret}`,
  ssh_key_comment: secret,
  host_key_type: "ssh-ed25519",
  pairing_command: command,
  last_verified_at: at,
  created_at: at,
  updated_at: at,
};
const slot = {
  slot_id: "cpu-0",
  purpose: "training",
  device_kind: "cpu",
  resource_id: "gpu-a/cpu-0",
  lifecycle_state: "online",
  generation: 2,
  token_id: secret,
  state_dir: `/opt/${secret}`,
  last_seen_at: at,
  busy: true,
  online: true,
  claimable: false,
  active_subject_id: jobId,
  execution_modes: ["container"],
  discovered_local_plugins: [{ package_dir: secret }],
};
const trainingNode = {
  node_id: "gpu-a",
  host,
  install_mode: "ssh",
  ssh_target: { remote_node_id: nodeId, username: secret },
  api_base_url: host,
  lifecycle_state: "online",
  slots: [slot],
  preview_slot_id: "preview",
  last_install_error: command,
  manual_setup_command: command,
};
const channel = {
  node_id: "gpu-a",
  mode: "ssh_data_channel",
  target_storage_host: host,
  detail: command,
  channel_epoch: 4,
  channel: {
    node_id: "gpu-a",
    channel_epoch: 4,
    state: "connected",
    control_path_verified: true,
    consumer_probe_ok: true,
    owner_runner_id: secret,
    last_heartbeat_at: at,
    expires_at: at,
    authorization: secret,
  },
};

test("远端身份与清理状态独立，按需包含解绑记录，关联训练节点按当前归属核对", async () => {
  const route = await section(remoteNodes(), "远端节点台账");
  const response = { [`${remote}?include_unpaired=false`]: { items: [node] } };
  const page = await open(route.search.apply("集群"), response);
  assert.match(page.summary, /指纹变化 1 · 待清理 1/);
  const unpaired = await open(choice(page, "已解绑"), {
    [`${remote}?include_unpaired=true`]: {
      items: [node, { ...node, id: other, status: "unpaired", remote_cleanup_status: "verified" }],
    },
  });
  assert.deepEqual(
    unpaired.items.map((row) => row.id),
    [other],
  );
  const selected = page.items[0].link;
  const current = await open(selected, { [`${remote}/${nodeId}`]: node });
  assert.equal(detail(current).最近观测与信任指纹一致, "否");
  assert.match(detail(current).限制, /暂停/);
  const related = await open(choice(current, "关联训练节点"), {
    [training]: [trainingNode, { ...trainingNode, node_id: "other", ssh_target: null }],
  });
  assert.deepEqual(
    related.items.map((row) => row.id),
    ["gpu-a"],
  );
  await assert.rejects(
    related.items[0].link.load(async () => [{ ...trainingNode, ssh_target: null }], null, root),
    /归属/,
  );
  await assert.rejects(
    selected.load(async () => ({ ...node, id: other }), null, root),
    /不符/,
  );
  await assert.rejects(
    route.load(async () => ({ items: [{ ...node, id: command }] }), null, root),
    /ID/,
  );
});

test("槽位忙碌与通道就绪分别显示，不把阻塞模式、缺失通道或代次变化当作可用", async () => {
  const route = await section(remoteNodes(), "训练节点");
  const page = await open(route, { [training]: [trainingNode] });
  assert.equal(page.items[0].values.busy, "1");
  assert.equal(page.items[0].values.available, "0");
  const selected = page.items[0].link;
  const transport = `${training}/gpu-a/data-channel`;
  const response = { [training]: [trainingNode], [transport]: channel };
  const info = detail(await open(selected, response));
  assert.equal(info.传输就绪, "是");
  assert.equal(info.活动任务, jobId);
  assert.equal(info.资源, "gpu-a/cpu-0");
  const blocked = detail(
    await open(selected, {
      ...response,
      [transport]: { ...channel, mode: "blocked", channel: null },
    }),
  );
  assert.equal(blocked.传输就绪, "否");
  for (const bad of [
    { ...channel, node_id: "other" },
    { ...channel, channel: { ...channel.channel, node_id: "other" } },
    { ...channel, channel_epoch: 8 },
    { ...channel, channel: null },
  ])
    await assert.rejects(
      selected.load(async (path) => (path === training ? [trainingNode] : bad), null, root),
      /不符|不一致/,
    );
  await assert.rejects(
    route.load(async () => [{ ...trainingNode, node_id: "../secrets" }], null, root),
    /标识/,
  );
  await assert.rejects(
    selected.load(
      async (path) =>
        path === training
          ? [{ ...trainingNode, slots: [{ ...slot, resource_id: "other/cpu-0" }] }]
          : channel,
      null,
      root,
    ),
    /不符/,
  );
});

test("推理通道区分请求方向和回程，隐藏输入地址、授权和探测原文", async () => {
  const route = await section(remoteNodes(), "推理数据通道");
  const item = {
    registry_id: other,
    name: "推理一",
    is_remote: true,
    connection_state: "return_unreachable",
    endpoint_url: host,
    channel_epoch: 4,
    channel_state: "expired",
    grant_token: secret,
    grant_expires_at: at,
    active_input_grants: 0,
    disconnect_reason: command,
    reachability: {
      platform_to_model_ok: true,
      model_to_input_ok: false,
      model_to_input_mode: "blocked",
      platform_to_model_detail: secret,
      model_to_input_detail: command,
      target_storage_host: "192.168.13.10",
    },
  };
  const page = await open(route, {
    "/admin/inference-data-channels?remote_only=true": { items: [item] },
  });
  const info = values(page.items[0].facts);
  assert.equal(info.平台到模型, "是");
  assert.equal(info.模型到输入, "否");
  assert.equal(info.通道状态, "已过期");
  assert.equal(info.活跃输入授权数, "0");
  assert.deepEqual(page.items[0].link, { kind: "instance", id: other });
  await assert.rejects(
    route.load(async () => ({ items: [{ ...item, reachability: {} }] }), null, root),
    /格式/,
  );
});
