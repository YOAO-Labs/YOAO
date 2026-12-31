import { strict as assert } from "node:assert";
import test from "node:test";
import { bindings, connections, location, locations, sites } from "../src/features/locations.ts";
import { storage } from "../src/features/storage.ts";

const lid = "10000000-0000-4000-8000-000000000001";
const cid = "20000000-0000-4000-8000-000000000002";
const did = "30000000-0000-4000-8000-000000000003";
const sid = "40000000-0000-4000-8000-000000000004";
const jid = "50000000-0000-4000-8000-000000000005";
const uid = "60000000-0000-4000-8000-000000000006";
const admin = { id: uid, role: "super_admin", edition: "team" };
const manager = { ...admin, role: "project_admin" };
const employee = { ...admin, role: "employee" };
const path = `/storage-locations/${lid}`;
const stamp = "2026-01-02T03:00:00Z";
const cursor = "a+/=&?";
const loc = {
  id: lid,
  name: "样本",
  kind: "filesystem",
  enabled: false,
  config_revision: 3,
  maintenance_state: "draining",
  maintenance_revision: 4,
  allowed_actions: ["read", "manage_location"],
  declared_capabilities: { reference: true, list: true, write: false },
  reference_denial_code: "location_disabled",
  root_handle: "controlled",
  relative_path: "frames/100%/raw",
  scope: "restricted",
  use_user_ids: [uid],
  cache_policy: "preview",
  original_cache_quota_bytes: 0,
  original_cache_ttl_seconds: 86400,
};
const usage = {
  coverage: "partial",
  scope: "visible_current_accepted_source_heads",
  source: "accepted_source_index",
  unit: "bytes",
  is_estimate: false,
  deduplication_basis: "location_frozen_address_and_object_version",
  includes_versions: true,
  known_size_bytes: 0,
  total_size_bytes: null,
  reference_count: 1,
  file_count: 0,
  duplicate_reference_count: 0,
  conflict_file_count: 0,
  inactive_reference_count: 1,
  incomparable_file_count: 1,
  unknown_reference_count: 1,
  measured_at: stamp,
  observed_from: null,
  observed_through: null,
};
const probe = {
  node_id: "worker:scan-1",
  config_revision: 3,
  observed_at: stamp,
  expires_at: "2026-01-02T03:05:00Z",
  ok: true,
  code: "ok",
  capabilities: { list: "verified", read: "unsupported", private: "do-not-render" },
};
const listed = {
  ...loc,
  source_usage: usage,
  health: {
    current_success_count: 1,
    current_failure_count: 0,
    stale_node_count: 0,
    observed_node_count: 1,
    measured_at: stamp,
    latest: probe,
    fresh_until: probe.expires_at,
  },
};

function get(expected, response) {
  return async (...args) => {
    assert.equal(args.length, 1, "storage views must only read metadata");
    const { pathname, searchParams } = new URL(args[0], "https://server.invalid");
    assert.equal(pathname, expected);
    return typeof response === "function" ? response(searchParams) : response;
  };
}
function page(items, total = null, next_cursor = null) {
  return { items, total, next_cursor, has_more: next_cursor !== null };
}
function hub(value = loc, actor = admin) {
  return location(value.id).load(get(`/storage-locations/${value.id}`, value), null, actor);
}
function row(content, id) {
  const value = content.items.find((item) => item.id === id);
  assert.ok(value, `missing ${id}`);
  return value;
}
function field(item, label) {
  return item.facts.find((fact) => fact.label === label)?.value;
}
function detail(content, label, group) {
  return content.items.find(
    ({ values }) => values.label === label && (!group || values.group === group),
  )?.values.value;
}
async function denied(route, actor) {
  let calls = 0;
  await assert.rejects(
    route.load(async () => calls++, null, actor),
    { status: 403 },
  );
  assert.equal(calls, 0);
}

test("location lists retain the server total and distinguish partial logical scale, expiry, and disabled access", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(probe.expires_at) });
  const result = await locations().load(
    get("/storage-locations", (q) => {
      assert.equal(q.get("cursor"), cursor);
      assert.equal(q.get("include_total"), "true");
      return page([listed], 41, "next");
    }),
    cursor,
    manager,
  );
  const item = row(result, lid);
  assert.equal(result.total, 41);
  assert.equal(result.nextCursor, "next");
  assert.deepEqual(item.link, { kind: "location", locationId: lid });
  assert.equal(item.values.state, "已停用");
  assert.equal(item.values.health, "摘要已过期");
  assert.equal(item.values.size, "总量未知");
  assert.equal(field(item, "已确认大小"), "0 B");
  assert.equal(field(item, "是否估算"), "否");
  assert.doesNotMatch(JSON.stringify(result), /controlled|frames|do-not-render|60000000-/);
  const privileged = await hub();
  assert.equal(field(row(privileged, "location"), "根下相对路径"), loc.relative_path);
  assert.equal(field(row(privileged, "location"), "数据管理员 ID"), uid);
  assert.equal(field(row(privileged, "capabilities"), "写入"), "否");
  await assert.rejects(
    locations().load(get("/storage-locations", page([listed], 2, cursor)), cursor, manager),
  );
});

test("a location aggregate and its latest reading expire independently without a new request", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
  const first = Date.parse(probe.expires_at);
  const last = first + 60_000;
  const health = {
    ...listed.health,
    current_success_count: 2,
    observed_node_count: 2,
    latest: { ...probe, expires_at: new Date(last).toISOString() },
  };
  let reads = 0;
  const initial = await locations().load(
    get("/storage-locations", () => {
      reads++;
      return page([{ ...listed, health }], 40, cursor);
    }),
    null,
    manager,
  );
  const latest = (view) =>
    row(view, lid).facts.find((f) => f.group === "探测记录" && f.label === "状态").value;
  assert.equal(row(initial, lid).values.health, "探测通过");
  assert.equal(initial.expiration.at, first);
  const partial = initial.expiration.update(first);
  assert.equal(row(partial, lid).values.health, "摘要已过期");
  assert.equal(field(row(partial, lid), "探测状态"), "摘要已过期");
  assert.equal(latest(partial), "探测通过");
  assert.equal(partial.expiration.at, last);
  const expired = partial.expiration.update(last);
  assert.equal(latest(expired), "已过期");
  assert.equal(expired.expiration, undefined);
  assert.equal(expired.total, 40);
  assert.equal(expired.nextCursor, cursor);
  assert.deepEqual(row(expired, lid).link, { kind: "location", locationId: lid });
  assert.equal(reads, 1);
  await assert.rejects(
    locations().load(
      get("/storage-locations", page([{ ...listed, health: { ...health, fresh_until: null } }])),
      null,
      manager,
    ),
  );
});

test("the roots menu reads configured handles including unregistered roots, never host paths", async () => {
  const menu = (actor) => storage().load(assert.fail, null, actor);
  assert.ok(!(await menu(manager)).items.some((item) => item.id === "roots"));
  const route = row(await menu(admin), "roots").link;
  for (const actor of [manager, employee]) await denied(route, actor);
  const load = (handles) => route.load(get("/storage-locations/roots", handles), null, admin);
  const result = await load(["controlled", "new-grant_2"]);
  assert.deepEqual(
    result.items.map((item) => item.values.handle),
    ["controlled", "new-grant_2"],
  );
  assert.equal(field(row(result, "root:new-grant_2"), "受控根标识"), "new-grant_2");
  const personal = { ...admin, edition: "personal" };
  const personalRoute = row(await menu(personal), "roots").link;
  const empty = await personalRoute.load(get("/storage-locations/roots", []), null, personal);
  assert.equal(empty.total, 0);
  assert.match(empty.empty, /暂无/);
  for (const invalid of [["/private/path"], [".."], [null], [{ handle: "name" }], "root"])
    await assert.rejects(load(invalid), /格式不正确/);
  assert.doesNotMatch(JSON.stringify(await load(["ak_private"])), /ak_private/);
});

test("stale links check roles on load; paths and declared actions do not bypass authorization", async () => {
  const privileged = await hub();
  const ordinary = await hub(loc, manager);
  for (const id of ["cache", "maintenance", "impact"]) {
    assert.ok(!ordinary.items.some((item) => item.id === id));
    await denied(row(privileged, id).link, manager);
  }
  for (const route of [
    locations(),
    location(lid),
    connections(),
    ...ordinary.items.map((item) => item.link).filter((link) => link?.load),
  ])
    await denied(route, employee);
  for (const route of [sites(), bindings()]) await denied(route, manager);
  await assert.rejects(hub({ ...loc, allowed_actions: [] }), { status: 403 });
  await assert.rejects(location(lid).load(get(path, { ...loc, id: did }), null, admin), /不符/);
  await assert.rejects(location("../roots").load(assert.fail, null, admin), /ID 无效/);
  const platform = await hub({
    ...loc,
    id: "4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7",
    kind: "s3",
    allowed_actions: ["read"],
  });
  assert.ok(row(platform, "impact").link);
  assert.ok(!platform.items.some(({ id }) => id === "cache" || id === "maintenance"));
});

test("saved connection facts keep exact remote keys while excluding addresses, credentials, foreign locations and owners", async () => {
  const config = {
    bucket: "public-bucket",
    region: "cn-west",
    base_prefix: "raw//./%2F/",
    use_ssl: false,
    endpoint: "https://internal.invalid/?X-Amz-Signature=do-not-render",
    access_key: "do-not-render",
    secret_key: "do-not-render",
    nested: { token: "do-not-render" },
  };
  const c = {
    id: cid,
    scope: "owner",
    name: "归档 token=do-not-render",
    kind: "s3",
    created_by: uid,
    project_id: null,
    revision: 2,
    secret_set: false,
    location_id: lid,
    config,
    created_at: stamp,
    updated_at: stamp,
  };
  const list = await connections().load(get("/storage-connections", [c]), null, manager);
  assert.equal(field(row(list, cid), "已配置凭据"), "否");
  const route = row(list, cid).link;
  const load = (data) => route.load(get(`/storage-connections/${cid}`, data), null, manager);
  const result = await load(c);
  assert.equal(field(row(result, "config"), "远程对象键前缀"), config.base_prefix);
  assert.equal(field(row(result, "config"), "启用加密传输"), "否");
  assert.deepEqual(row(result, "location").link, { kind: "location", locationId: lid });
  assert.doesNotMatch(JSON.stringify([list, result]), /do-not-render|internal.invalid|X-Amz/);
  await assert.rejects(load({ ...c, id: did }), /不符/);
  await assert.rejects(load({ ...c, created_by: did }), { status: 403 });
  const linked = row(
    await hub({ ...loc, kind: "s3", connection_id: cid }, manager),
    "connection",
  ).link;
  await assert.rejects(
    linked.load(get(`/storage-connections/${cid}`, { ...c, location_id: did }), null, manager),
    /不符/,
  );
  await denied(linked, employee);
  const sftp = await load({
    ...c,
    kind: "sftp",
    scope: "global",
    created_by: did,
    config: {
      base_path: "/incoming/",
      username: "do-not-render",
      host: "internal.invalid",
      port: 22,
      auth_type: "key",
      private_key: "do-not-render",
      bucket: "do-not-render",
    },
  });
  assert.equal(field(row(sftp, "config"), "远程受控目录"), "/incoming/");
  assert.doesNotMatch(JSON.stringify(sftp), /do-not-render|internal.invalid/);
  const hidden = await load({
    ...c,
    config: { ...config, base_prefix: "https://internal.invalid?token=do-not-render" },
  });
  assert.equal(field(row(hidden, "config"), "远程对象键前缀"), "[路径已隐藏]");
});

test("historical probe status and scan node selection stay distinct from live verification", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(probe.expires_at) });
  const home = await hub(loc, manager);
  const records = await row(home, "probes").link.load(
    get(`${path}/probes`, [probe]),
    null,
    manager,
  );
  assert.equal(records.items[0].values.state, "已过期");
  assert.equal(field(records.items[0], "读取"), "不支持");
  assert.doesNotMatch(JSON.stringify(records), /do-not-render/);
  const data = {
    location_id: lid,
    location_kind: loc.kind,
    status: "location_not_qualified",
    discovery_status: "ok",
    reference_denial_code: "location_disabled",
    default_node_id: null,
    measured_at: stamp,
    nodes: [
      {
        node_id: "scan-1",
        online: true,
        usable: false,
        verified: false,
        needs_probe: false,
        probe_ok: false,
        probe_status: "stale",
        probe_code: "stale",
        stale_reason: "maintenance_revision_changed",
        unusable_reason: "location_disabled",
      },
    ],
  };
  const load = (data) =>
    row(home, "nodes").link.load(get(`${path}/scan-nodes`, data), null, manager);
  const result = await load(data);
  assert.equal(field(result.items[1], "失效原因码"), "maintenance_revision_changed");
  assert.equal(field(result.items[1], "可用"), "否");
  await assert.rejects(load({ ...data, location_id: did }), /不符/);
  const offline = await load({ ...data, status: "no_online_workers", nodes: [] });
  assert.match(row(offline, "discovery").values.summary, /没有在线/);
});

test("each probe loses success and verification at its own deadline without probing again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
  const first = Date.parse(probe.expires_at);
  const last = first + 30_000;
  const route = row(await hub(loc, manager), "probes").link;
  let reads = 0;
  const initial = await route.load(
    get(`${path}/probes`, () => {
      reads++;
      return [
        { ...probe, node_id: "worker:later", expires_at: new Date(last).toISOString() },
        probe,
        {
          ...probe,
          node_id: "worker:old",
          config_revision: 2,
          expires_at: new Date(last + 1).toISOString(),
        },
      ];
    }),
    null,
    manager,
  );
  assert.equal(initial.expiration.at, first);
  const partial = initial.expiration.update(first);
  const expired = row(partial, `probe:${probe.node_id}`);
  assert.equal(expired.values.state, "已过期");
  assert.equal(field(expired, "状态"), "已过期");
  assert.equal(field(expired, "列举"), "未知");
  assert.equal(field(expired, "读取"), "不支持");
  assert.equal(row(partial, "probe:worker:later").values.state, "探测通过");
  assert.equal(partial.expiration.at, last);
  const complete = partial.expiration.update(last + 1);
  assert.equal(row(complete, "probe:worker:later").values.state, "已过期");
  assert.equal(row(complete, "probe:worker:old").values.state, "配置已变化");
  assert.equal(complete.expiration, undefined);
  assert.equal(reads, 1);
});

test("scan-node expiry invalidates verification, not heartbeat eligibility or older stale reasons", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
  const expires = Date.parse(probe.expires_at);
  const node = {
    node_id: "scan-1",
    online: true,
    usable: true,
    verified: true,
    needs_probe: false,
    probe_ok: true,
    probe_status: "verified",
    probe_code: "ok",
    observed_at: stamp,
    expires_at: probe.expires_at,
  };
  const old = {
    ...node,
    node_id: "scan-2",
    verified: false,
    needs_probe: true,
    probe_ok: false,
    probe_status: "stale",
    probe_code: "stale",
    stale_reason: "config_revision_changed",
  };
  const data = {
    location_id: lid,
    location_kind: loc.kind,
    status: "ready",
    discovery_status: "ok",
    default_node_id: node.node_id,
    measured_at: stamp,
    nodes: [node, old],
  };
  const route = row(await hub({ ...loc, enabled: true }, manager), "nodes").link;
  let reads = 0;
  const initial = await route.load(
    get(`${path}/scan-nodes`, () => {
      reads++;
      return data;
    }),
    null,
    manager,
  );
  assert.equal(field(row(initial, "discovery"), "有效核验节点数"), "1");
  assert.equal(initial.expiration.at, expires);
  const expired = initial.expiration.update(expires);
  const current = row(expired, "node:scan-1");
  assert.match(current.values.summary, /已过期/);
  assert.equal(field(current, "探测通过"), "否");
  assert.equal(field(current, "已核验"), "否");
  assert.equal(field(current, "需要探测"), "是");
  assert.equal(field(current, "可用"), "是");
  assert.equal(field(current, "失效原因码"), "probe_expired");
  assert.equal(field(row(expired, "node:scan-2"), "失效原因码"), "config_revision_changed");
  assert.equal(field(row(expired, "discovery"), "有效核验节点数"), "0");
  assert.match(row(expired, "discovery").values.summary, /已过期/);
  assert.equal(expired.expiration, undefined);
  assert.equal(reads, 1);
  await assert.rejects(
    route.load(
      get(`${path}/scan-nodes`, { ...data, nodes: [{ ...node, expires_at: null }] }),
      null,
      manager,
    ),
  );
});

test("source and AsyncJob streams paginate independently and deleted datasets never get a source link", async () => {
  const home = await hub(loc, manager);
  assert.deepEqual(row(home, "datasets").link, { kind: "datasets", locationId: lid });
  const run = {
    run_id: cid,
    scan_run_id: cid,
    job_id: null,
    status: "failed",
    phase: "validating",
    complete: false,
    matches_current_config: false,
    created_at: stamp,
    completed_at: null,
  };
  const source = {
    source_id: sid,
    source_name: "镜头",
    dataset_id: did,
    dataset_name: "街景",
    enabled: true,
    unregistered_at: null,
    diagnostics: {
      scan: { recent: run, last_complete: null },
      preflight: { recent: null, last_complete: null },
      references: {
        scope: "stored_reference_items",
        total: 1,
        original_counts: {
          verified: 0,
          unverified: 0,
          missing: 0,
          changed: 0,
          preview_only: 1,
          unavailable: 0,
        },
        preview_counts: { ready: 1, failed: 0, not_requested: 0, blocked: 0, unrecorded: 0 },
        observed_from: stamp,
        observed_through: stamp,
        preview_recorded_at: stamp,
        original_cache_recorded_count: 0,
      },
    },
  };
  const job = {
    id: jid,
    kind: "dataset_scan",
    status: "failed",
    created_at: stamp,
    completed_at: null,
  };
  const data = {
    ...page(
      [
        source,
        { ...source, source_id: uid, dataset_id: null, dataset_name: null, unregistered_at: stamp },
      ],
      39,
      "next-source",
    ),
    location_id: lid,
    dataset_count: 5,
    usage,
    jobs: page([job], null, "next-job"),
  };
  const load = (key, response, after) =>
    row(home, key).link.load(get(`${path}/source-summary`, response), after, manager);
  const sources = await load(
    "sources",
    (q) => {
      assert.equal(q.get("cursor"), cursor);
      assert.equal(q.has("jobs_cursor"), false);
      return data;
    },
    cursor,
  );
  assert.equal(sources.total, 39);
  assert.equal(sources.nextCursor, "next-source");
  assert.deepEqual(row(sources, sid).link, { kind: "source", datasetId: did, sourceId: sid });
  assert.equal(row(sources, uid).link, undefined);
  assert.equal(row(sources, uid).values.state, "已注销");
  assert.equal(field(row(sources, sid), "仅预览可用"), "1");
  assert.equal(field(row(sources, sid), "匹配当前配置"), "否");
  assert.equal(field(row(sources, sid), "后台任务 ID"), "未保留");
  const jobs = await load(
    "jobs",
    (q) => {
      assert.equal(q.get("jobs_cursor"), cursor);
      assert.equal(q.has("cursor"), false);
      return data;
    },
    cursor,
  );
  assert.equal(jobs.total, null);
  assert.equal(jobs.nextCursor, "next-job");
  assert.deepEqual(row(jobs, jid).link, { kind: "job", id: jid });
  const scale = await load("scale", data, null);
  assert.equal(detail(scale, "受影响数据集"), "5");
  assert.equal(detail(scale, "逻辑总量"), "总量未知");
  await assert.rejects(load("jobs", { ...data, location_id: uid }, null), /不符/);
  await assert.rejects(
    load("sources", { ...data, items: [{ ...source, dataset_id: "../wrong" }] }, null),
    /ID 无效/,
  );
});

test("fault state choices retain location scope, history and UTC attempt denominators even without active faults", async () => {
  const route = row(await hub(loc, manager), "faults").link;
  const fault = {
    id: cid,
    location_id: lid,
    dataset_id: did,
    source_id: sid,
    source_name: "影像",
    job_id: jid,
    node_id: "worker-a",
    operation: "scan",
    category: "access_denied",
    state: "recovered",
    scope_status: "historical",
    first_failed_at: stamp,
    last_failed_at: stamp,
    recovered_at: stamp,
    failure_count: 2,
    responsible_role: "platform_admin",
    responsible_user_id: null,
  };
  const rates = {
    timezone: "UTC",
    coverage: "recorded_attempts_only",
    unit: "attempt",
    measured_at: stamp,
    window_start: "2026-01-02T00:00:00Z",
    window_end: stamp,
    original_read: { success_count: 1, failure_count: 1, total_count: 2, failure_rate: 0.5 },
    preview_generate: { success_count: 0, failure_count: 0, total_count: 0, failure_rate: null },
  };
  const data = {
    ...page([], 0),
    observation_only: true,
    counts: { active: 0, recovered: 4 },
    rates,
  };
  const endpoint = `${path}/faults`;
  const active = await route.load(
    get(endpoint, (q) => {
      assert.equal(q.get("state"), "active");
      return data;
    }),
    null,
    manager,
  );
  assert.equal(active.total, 0);
  const choice = (label) => active.choices.find((c) => c.label === label).link;
  const recovered = await choice("已恢复").load(
    get(endpoint, (q) => {
      assert.equal(q.get("state"), "recovered");
      assert.equal(q.get("cursor"), cursor);
      return { ...data, ...page([fault], 4, "more") };
    }),
    cursor,
    manager,
  );
  assert.equal(recovered.nextCursor, "more");
  assert.equal(field(row(recovered, cid), "范围"), "历史配置或内容范围");
  assert.deepEqual(row(recovered, cid).link, { kind: "source", datasetId: did, sourceId: sid });
  assert.equal(row(recovered, cid).choices, undefined);
  const privileged = await choice("已恢复").load(
    get(endpoint, { ...data, ...page([fault], 1) }),
    null,
    admin,
  );
  const history = row(privileged, cid).choices[0].link;
  await denied(history, manager);
  await history.load(
    get("/audit-logs", (q) => {
      assert.equal(q.get("target_type"), "storage_location");
      assert.equal(q.get("detail_key"), "fault_id");
      assert.equal(q.get("detail_value"), cid);
      return page([]);
    }),
    null,
    admin,
  );
  const rate = await choice("当日故障率").load(
    get(endpoint, (q) => {
      assert.equal(q.has("cursor"), false);
      return data;
    }),
    null,
    manager,
  );
  assert.equal(detail(rate, "失败率", "原件读取"), "50%");
  assert.equal(detail(rate, "失败率", "预览生成"), "暂无完成尝试");
  await assert.rejects(
    route.load(get(endpoint, { ...data, items: [fault] }), null, manager),
    /不符/,
  );
  await assert.rejects(
    choice("全部").load(
      get(endpoint, { ...data, items: [{ ...fault, location_id: did }] }),
      null,
      manager,
    ),
    /不符/,
  );
  await denied(choice("当日故障率"), employee);
});

test("cache rechecks management and revision; maintenance never infers completeness or cleanup permission", async () => {
  const home = await hub();
  const cache = row(home, "cache").link;
  const zero = { bytes: 0, count: 0 };
  const data = {
    expected_revision: 3,
    cache_policy: "preview",
    quota_bytes: 0,
    charged_bytes: 0,
    uploading: zero,
    ready: zero,
    deleting: zero,
    failed_count: 0,
    uncertain_count: 1,
    ttl_seconds: 86400,
    measured_at: stamp,
  };
  const load = (usage) =>
    cache.load(
      async (...args) =>
        args[0] === path ? get(path, loc)(...args) : get(`${path}/original-cache`, usage)(...args),
      null,
      admin,
    );
  const usageResult = await load(data);
  assert.equal(detail(usageResult, "额度"), "0 B");
  assert.equal(detail(usageResult, "待确认写入"), "1");
  await assert.rejects(load({ ...data, expected_revision: 4 }), /修订不符/);
  await assert.rejects(
    cache.load(get(path, { ...loc, allowed_actions: ["read"] }), null, admin),
    /权限/,
  );
  const maintenance = row(home, "maintenance").link;
  const status = {
    location_id: lid,
    coverage: "registered_location_access_only",
    state: "draining",
    open_operations: 55,
    has_more: true,
    protocol_enabled: false,
    physical_cleanup_permission: false,
    revision: 4,
    measured_at: stamp,
    changed_by: null,
    changed_at: null,
    operations: [{ id: cid, node_id: "node", purpose: "scan", revision: 3, started_at: stamp }],
  };
  const access = await maintenance.load(get(`${path}/maintenance`, status), null, admin);
  assert.match(access.summary, /未启用.*1 \/ 55/);
  assert.equal(field(row(access, "state"), "仍有未列出记录"), "是");
  assert.equal(row(access, cid).link, undefined);
  await assert.rejects(
    maintenance.load(get(`${path}/maintenance`, { ...status, location_id: did }), null, admin),
    /不符/,
  );
  const impact = row(home, "impact").link;
  const snapshot = {
    location_id: lid,
    config_revision: 3,
    scope: "stored_dependencies",
    execution_permission: false,
    input_coverage: "current_task_links_only",
    frozen_coverage: "recorded_location_lineage_only",
    measured_at: stamp,
    counts: {
      target_records: 0,
      target_versions: 0,
      unlocated_targets: 3,
      cache_bytes: 1024,
      preview_bytes: 0,
      active_scans: 0,
      extra: "do-not-render",
    },
  };
  const result = await impact.load(get(`${path}/maintenance-impact`, snapshot), null, admin);
  assert.equal(detail(result, "全平台未定位责任（未归入此处）"), "3");
  assert.equal(detail(result, "原图缓存大小"), "1 KiB");
  assert.doesNotMatch(JSON.stringify(result), /do-not-render/);
  await assert.rejects(
    impact.load(
      get(`${path}/maintenance-impact`, { ...snapshot, config_revision: 5 }),
      null,
      admin,
    ),
    /不符/,
  );
});

test("binding generation zero and missing allocations are distinct from a mismatch", async () => {
  const binding = {
    purpose: "datasets",
    bucket: "out//%2F",
    location_id: lid,
    location_config_revision: 2,
    generation: 0,
    state: "mismatch",
    change_policy: "reviewed_dataset_switch",
    read_policy: "consumer_owned_compatibility",
    write_policy: "current_binding",
  };
  const rows = await bindings().load(
    get("/storage-locations/bindings", [
      binding,
      {
        ...binding,
        purpose: "training",
        generation: null,
        state: "missing",
        location_id: null,
        bucket: null,
      },
    ]),
    null,
    admin,
  );
  assert.equal(row(rows, "datasets").values.state, "配置不匹配");
  assert.equal(field(row(rows, "datasets"), "远程桶 / 前缀"), binding.bucket);
  assert.equal(field(row(rows, "datasets"), "用途代次"), "0");
  assert.deepEqual(row(rows, "datasets").link, { kind: "location", locationId: lid });
  assert.equal(row(rows, "training").link, undefined);
  assert.equal(field(row(rows, "training"), "用途代次"), "—");
});

test("site, Agent, and location scopes cannot be mixed or reused after a demotion", async () => {
  const site = { id: sid, name: "华东", region: null, created_by: uid, created_at: stamp };
  const agent = {
    id: cid,
    site_id: sid,
    name: "Agent 甲",
    state: "degraded",
    draining: true,
    protocol_version: 1,
    credential_revision: 7,
    pair_expires_at: null,
    revoked_at: null,
    last_seen: stamp,
    session_id: jid,
    created_by: uid,
    created_at: stamp,
    roots: [{ root_handle: "media", root_revision: 3, absolute_path: "do-not-render" }],
    limits: {
      max_concurrency: 1,
      bandwidth_bytes_per_second: 2048,
      max_bytes: 1024,
      capabilities: ["extended_reads"],
    },
    reported_limits: null,
    pair_code: "do-not-render",
  };
  const result = await sites().load(
    get("/site-agents/sites", (q) => {
      assert.equal(q.get("cursor"), cursor);
      return page([site], 22, "next-site");
    }),
    cursor,
    admin,
  );
  assert.equal(result.nextCursor, "next-site");
  const siteRoute = row(result, sid).link;
  const agentsPath = "/site-agents/agents";
  const list = await siteRoute.load(
    get(agentsPath, (q) => {
      assert.equal(q.get("site_id"), sid);
      assert.equal(q.get("cursor"), cursor);
      return page([agent], 24, "next-agent");
    }),
    cursor,
    admin,
  );
  assert.equal(list.nextCursor, "next-agent");
  const detailRoute = row(list, cid).link;
  const info = await detailRoute.load(
    get(agentsPath, (q) => {
      assert.equal(q.get("agent_id"), cid);
      assert.equal(q.get("site_id"), sid);
      return page([agent], 1);
    }),
    null,
    admin,
  );
  assert.equal(field(row(info, "agent"), "已暂停派发"), "是");
  assert.equal(field(row(info, "budget"), "带宽上限（每秒）"), "2 KiB");
  assert.equal(field(row(info, "budget"), "状态"), "尚未报告运行预算");
  assert.equal(field(row(info, "root:media"), "根修订"), "3");
  assert.doesNotMatch(JSON.stringify([list, info]), /do-not-render|50000000-/);
  const related = row(info, "locations").link;
  const linked = { ...listed, kind: "agent", agent_id: cid, site_id: sid, root_revision: 3 };
  const locationPage = await related.load(
    get("/storage-locations", (q) => {
      assert.equal(q.get("agent_id"), cid);
      assert.equal(q.get("cursor"), cursor);
      return page([linked], 21);
    }),
    cursor,
    admin,
  );
  assert.deepEqual(row(locationPage, lid).link, { kind: "location", locationId: lid });
  for (const route of [siteRoute, detailRoute, related]) await denied(route, manager);
  await assert.rejects(
    siteRoute.load(get(agentsPath, page([{ ...agent, site_id: did }])), null, admin),
    /不符/,
  );
  await assert.rejects(
    detailRoute.load(get(agentsPath, page([{ ...agent, id: did }])), null, admin),
    /不符/,
  );
  await assert.rejects(
    related.load(get("/storage-locations", page([{ ...linked, agent_id: did }])), null, admin),
    /不符/,
  );
  const ordinary = await hub(linked, manager);
  assert.ok(
    !ordinary.items.some(({ id }) => ["cache", "maintenance", "impact", "agent"].includes(id)),
  );
});
