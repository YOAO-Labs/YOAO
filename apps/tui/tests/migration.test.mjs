import { strict as assert } from "node:assert";
import test from "node:test";
import { migration } from "../src/features/migration.ts";

const admin = { role: "super_admin" };
const source = "10000000-0000-4000-8000-000000000001";
const destination = "20000000-0000-4000-8000-000000000002";
const inventoryJob = "30000000-0000-4000-8000-000000000003";
const copyJob = "40000000-0000-4000-8000-000000000004";
const copyId = "50000000-0000-4000-8000-000000000005";
const parentId = "60000000-0000-4000-8000-000000000006";
const windowId = "70000000-0000-4000-8000-000000000007";
const finalId = "80000000-0000-4000-8000-000000000008";
const time = "2026-05-01T12:00:00Z";
const cursor = "a+b/c?=d&x=5";
const handling = {
  annotations: "migrate",
  datasets: "retain",
  "bug-reports": "retain",
  "media-cache": "rebuild",
  "audit-archive": "migrate",
  import: "rebuild",
  export: "retain",
  avatars: "migrate",
  training: "retain",
  unexpected: "private-value",
};
const inventory = {
  job_id: inventoryJob,
  scope: "selected-configured-source",
  source_location_id: source,
  created_at: time,
  started_at: time,
  completed_at: time,
  status: "completed",
  cancel_requested: false,
  report_available: true,
  report_sha256: "f".repeat(64),
  report_size_bytes: 9999,
  complete: false,
  error_code: "inventory_incomplete",
  migration_ready: false,
  handling,
  limits: {
    max_pages: 1000,
    max_entries: 10000,
    max_object_bytes: 1024,
    max_total_bytes: 2048,
    max_seconds: 60,
    read_timeout_seconds: 30,
    page_size: 100,
  },
  counts: {
    buckets: 9,
    objects: 2,
    delete_markers: 1,
    multipart: 0,
    verified_objects: 0,
    verified_bytes: 0,
    bytes_read: 21,
    pages: 10,
    issues: 2,
    entries: 3,
  },
  report: "private-value",
  locator: "internal-bucket/private-value",
};
const copy = {
  copy_id: copyId,
  parent_copy_id: parentId,
  generation: 2,
  read_only: false,
  parent_evidence_sha256: "e".repeat(64),
  created_at: time,
  updated_at: time,
  source_inventory_job_id: inventoryJob,
  source_report_sha256: inventory.report_sha256,
  source_complete: false,
  target_location_id: destination,
  target_name: "归档 https://private-value/path?token=private-value",
  handling,
  limits: {
    max_objects: 10,
    max_object_bytes: 65536,
    max_source_bytes: 65536,
    max_upload_bytes: 65536,
    max_verify_bytes: 65536,
    max_seconds: 600,
    connect_timeout_seconds: 10,
    read_timeout_seconds: 30,
  },
  prepared: true,
  job_id: copyJob,
  operation: "verify",
  status: "completed",
  cancel_requested: false,
  counts: { verified: 1, pending: 0, writing: 0, uncertain: 1, failed: 2, skipped: 3 },
  decisions: { copy: 4, retain: 1, source_unverified: 2, "private-value": 9 },
  source_summary: {
    complete: false,
    objects: 7,
    delete_markers: 0,
    unverified_objects: 2,
    over_object_limit: 0,
    exact_catalog_matches: 0,
    "private-value": 8,
  },
  catalog_summary: {
    complete: false,
    enumeration_complete: true,
    resolution_complete: false,
    counts: { references: 3, conflicts: 0, resolution_unknown: 3 },
  },
  generation_summary: {
    reused_objects: 1,
    new_objects: 2,
    mutable_recopies: 1,
    source_identity_conflicts: 0,
    previous_only_objects: 2,
    delete_markers: 0,
    history_records: 3,
  },
  copy_subset_complete: false,
  error_code: null,
  migration_ready: false,
  checkpoint_available: true,
  checkpoint: "private-value",
  selected_count: 1,
  selected_verified_count: 1,
  attempt_subset_complete: true,
  io: { objects: 1, source_bytes: 0, upload_bytes: 0, verify_bytes: 4096, "private-value": 5 },
  window_id: windowId,
  window_revision: 2,
};
const windowItem = {
  window_id: windowId,
  parent_copy_id: parentId,
  target_location_id: destination,
  state: "draining",
  revision: 1,
  source_gate_revision: 3,
  source_config_revision: 2,
  registered_operations: 0,
  registered_access_drained: false,
  source_quiescence_proven: false,
  migration_ready: false,
  created_at: time,
  updated_at: time,
};
const finalization = {
  finalization_id: finalId,
  revision: 3,
  window_revision: 2,
  state: "sealed",
  created_at: time,
  updated_at: time,
  native_observed_at: time,
  sealed_at: time,
  copy_id: copyId,
  inventory_job_id: inventoryJob,
  counts: { copied_objects: 2, retained_objects: 0, rebuild_objects: 3, "private-value": 4 },
  migration_ready: false,
  native: "private-value",
};

function row(page, id) {
  const result = page.items.find((entry) => entry.id === id);
  assert.ok(result, `missing ${id}`);
  return result;
}
function fields(page, id) {
  return Object.fromEntries(row(page, id).facts.map(({ label, value }) => [label, value]));
}
function list(item, next = null) {
  return { items: [item], total: next ? 41 : null, next_cursor: next, has_more: next !== null };
}
function reader(pathname, data, expectedCursor = null, expectedInventory = null) {
  return async (path, body) => {
    const url = new URL(path, "https://test.invalid");
    assert.equal(body, undefined);
    assert.equal(url.pathname, `/storage/migration-${pathname}`);
    assert.equal(url.searchParams.get("cursor"), expectedCursor);
    assert.equal(url.searchParams.get("inventory_job_id"), expectedInventory);
    return data;
  };
}
const hub = await migration().load(assert.fail, null, admin);
const history = (key) => row(hub, key).link;
async function detail(key, id, data) {
  const page = await history(key).load(reader(key, list(data)), null, admin);
  assert.doesNotMatch(JSON.stringify(page), /private-value/);
  return row(page, id).link;
}

test("a partial source with a report can have candidates, not verified targets; retain inventory scope and opaque cursors", async () => {
  const route = history("inventories");
  const page = await route.load(reader("inventories", list(inventory, cursor)), null, admin);
  assert.equal(page.nextCursor, cursor);
  assert.equal(page.total, 41);
  const facts = fields(page, inventoryJob);
  assert.equal(facts["完整性"], "不完整");
  assert.equal(facts["已核验对象"], "0");
  assert.match(facts["原因"], /inventory_incomplete/);
  const next = await route.load(reader("inventories", list(inventory), cursor), cursor, admin);
  const link = row(next, inventoryJob).link;
  const details = await link.load(reader("inventories", list(inventory), cursor), null, admin);
  assert.equal(fields(details, "handling")["派生媒体缓存"], "后续重建");
  assert.deepEqual(row(details, "job").link, { kind: "job", id: inventoryJob });
  const target = {
    location_id: destination,
    config_revision: 2,
    name: "S3 密钥 token=private-value",
    credentials: "private-value",
  };
  const targets = row(details, "targets").link;
  const candidates = await targets.load(
    reader("copy-targets", list(target), cursor, inventoryJob),
    cursor,
    admin,
  );
  assert.equal(candidates.total, null);
  assert.equal(fields(candidates, destination)["配置修订"], "2");
  assert.deepEqual(row(candidates, destination).link, {
    kind: "location",
    locationId: destination,
  });
  assert.match(candidates.summary, /不代表目标能力已验证/);
  assert.doesNotMatch(JSON.stringify([page, details, candidates]), /private-value/);
  await assert.rejects(
    link.load(reader("inventories", list({ ...inventory, job_id: copyJob }), cursor), null, admin),
    /不在原页/,
  );
});

test("window-bound or unavailable reports never offer new initial destinations", async () => {
  for (const data of [
    { ...inventory, window_id: windowId, window_revision: 2 },
    {
      ...inventory,
      status: "running",
      cancel_requested: true,
      complete: null,
      counts: null,
      report_available: false,
      report_sha256: null,
    },
  ]) {
    const link = await detail("inventories", inventoryJob, data);
    const page = await link.load(reader("inventories", list(data)), null, admin);
    assert.ok(!page.items.some((item) => item.id === "targets"));
    if (data.window_id) assert.equal(fields(page, "window")["绑定修订"], "2");
    else {
      assert.equal(fields(page, "inventory")["完整性"], "待确认");
      assert.match(fields(page, "inventory")["取消说明"], /尚未确认停止/);
    }
  }
});

test("successful selected verification is separate from cumulative failures, unconfirmed writes, generation and catalog coverage", async () => {
  const link = await detail("copies", copyId, copy);
  const page = await link.load(reader(`copies/${copyId}`, copy), null, admin);
  assert.equal(fields(page, "copy")["核验范围"], "可复制子集尚未全部核验");
  assert.equal(fields(page, "copy")["结果不明"], "1");
  assert.equal(fields(page, "verification")["选定子集全部核验"], "是");
  assert.equal(fields(page, "verification")["源读取（字节）"], "0");
  assert.equal(fields(page, "source")["定位完整"], "否");
  assert.equal(fields(page, "generation")["本次未观察到"], "2");
  assert.equal(fields(page, "decisions")["源未核验"], "2");
  assert.deepEqual(row(page, "job").link, { kind: "job", id: copyJob });
  assert.deepEqual(row(page, "inventory-job").link, { kind: "job", id: inventoryJob });
  assert.doesNotMatch(JSON.stringify(page), /private-value/);
  const expired = {
    ...copy,
    job_id: "bad/private-value",
    source_inventory_job_id: null,
    read_only: true,
    successor_copy_id: source,
    decisions: { retain: 3 },
    copy_subset_complete: true,
  };
  const previous = await link.load(reader(`copies/${copyId}`, expired), null, admin);
  assert.ok(!previous.items.some((item) => item.link?.kind === "job"));
  assert.equal(fields(previous, "copy")["核验范围"], "无可复制对象");
  assert.equal(fields(previous, "copy")["批次只读"], "是");
  assert.match(fields(previous, "source")["清单作业"], /引用已过期/);
  assert.doesNotMatch(JSON.stringify(previous), /private-value/);
  await assert.rejects(
    row(page, "parent").link.load(reader(`copies/${parentId}`, copy), null, admin),
    /不符/,
  );
  await assert.rejects(
    link.load(reader(`copies/${copyId}`, { ...copy, target_location_id: source }), null, admin),
    /不符/,
  );
});

test("failed objects stay bound to the copy; only digest, size and reason are shown", async () => {
  const detailLink = await detail("copies", copyId, copy);
  const page = await detailLink.load(reader(`copies/${copyId}`, copy), null, admin);
  const route = row(page, "failed").link;
  const path = `copies/${copyId}/failed-objects`;
  const entry = {
    object_id: "a".repeat(64),
    size_bytes: 0,
    error_code: "target_version_unconfirmed",
    target_key: "private-value",
  };
  const first = await route.load(reader(path, list(entry, cursor)), null, admin);
  assert.equal(first.total, 41);
  assert.equal(fields(first, entry.object_id)["大小（字节）"], "0");
  assert.match(fields(first, entry.object_id)["失败原因"], /无法确认.*target_version_unconfirmed/);
  const last = await route.load(
    reader(path, list({ ...entry, error_code: "token=private-value" }), cursor),
    first.nextCursor,
    admin,
  );
  assert.equal(last.nextCursor, null);
  assert.doesNotMatch(JSON.stringify([first, last]), /private-value/);
  await assert.rejects(route.load(reader(path, list(entry, cursor), cursor), cursor, admin));
  await assert.rejects(
    route.load(reader(path, list({ ...entry, object_id: "s3://private-value" })), null, admin),
    /摘要/,
  );
});

test("zero registered operations do not prove a stop; sealed history is not a live fence or migration result", async () => {
  const link = await detail("windows", windowId, windowItem);
  const path = `windows/${windowId}`;
  const pending = await link.load(reader(path, windowItem), null, admin);
  assert.match(fields(pending, "window")["说明"], /仍需显式确认停止/);
  assert.equal(fields(pending, "window")["已证明全源停写"], "否");
  const sealed = {
    ...windowItem,
    state: "stopped",
    registered_access_drained: true,
    revision: 3,
    finalization,
  };
  const page = await link.load(reader(path, sealed), null, admin);
  assert.equal(fields(page, "finalization")["保留"], "0");
  assert.match(fields(page, "finalization")["范围"], /不证明.*不代表业务切换或迁移完成/);
  assert.deepEqual(row(page, "inventory-job").link, { kind: "job", id: inventoryJob });
  assert.doesNotMatch(JSON.stringify(page), /private-value/);
  const finalLink = row(page, "final-copy").link;
  await assert.rejects(
    finalLink.load(reader(`copies/${copyId}`, { ...copy, window_id: null }), null, admin),
    /不符/,
  );
  await assert.rejects(
    link.load(reader(path, { ...sealed, window_id: source }), null, admin),
    /不符/,
  );
  const badBinding = { ...copy, window_id: "../private-value" };
  const copyLink = await detail("copies", copyId, copy);
  await assert.rejects(
    copyLink.load(reader(`copies/${copyId}`, badBinding), null, admin),
    /ID 无效/,
  );
});

test("every migration route rechecks super-admin before reading, including retained nested links", async () => {
  const inventoryLink = await detail("inventories", inventoryJob, inventory);
  const copyLink = await detail("copies", copyId, copy);
  const windowLink = await detail("windows", windowId, windowItem);
  const inventoryPage = await inventoryLink.load(
    reader("inventories", list(inventory)),
    null,
    admin,
  );
  const copyPage = await copyLink.load(reader(`copies/${copyId}`, copy), null, admin);
  const windowPage = await windowLink.load(
    reader(`windows/${windowId}`, { ...windowItem, finalization }),
    null,
    admin,
  );
  let requests = 0;
  for (const link of [
    migration(),
    history("inventories"),
    history("copies"),
    history("windows"),
    inventoryLink,
    copyLink,
    windowLink,
    row(inventoryPage, "targets").link,
    row(copyPage, "failed").link,
    row(copyPage, "window").link,
    row(windowPage, "final-copy").link,
    row(windowPage, "parent").link,
  ]) {
    for (const role of ["project_admin", "employee"]) {
      await assert.rejects(
        link.load(async () => requests++, cursor, { role }),
        /仅超级管理员/,
      );
    }
  }
  assert.equal(requests, 0);
});
