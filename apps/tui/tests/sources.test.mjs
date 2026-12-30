import assert from "node:assert/strict";
import { test } from "node:test";
import { source, sources } from "../src/features/sources.ts";

const datasetId = "00000000-0000-4000-8000-000000000001";
const sourceId = "00000000-0000-4000-8000-000000000002";
const locationId = "00000000-0000-4000-8000-000000000003";
const scanId = "00000000-0000-4000-8000-000000000004";
const registrationId = "00000000-0000-4000-8000-000000000005";
const itemId = "00000000-0000-4000-8000-000000000006";
const revisionId = "00000000-0000-4000-8000-000000000007";
const jobId = "00000000-0000-4000-8000-000000000008";
const other = "00000000-0000-4000-8000-000000000009";
const owner = {
  id: "00000000-0000-4000-8000-000000000010",
  role: "project_admin",
  edition: "team",
};
const digest = "a".repeat(64);
const nextDigest = "b".repeat(64);
const sha = "c".repeat(64);
const cursor = "路径/+?&=%";
const timestamp = "2026-11-01T09:00:00Z";
const path = "道路//%2F/./车.png";
const signed = "https://private.invalid/images?signature=hidden";
const dataset = {
  id: datasetId,
  name: "路况",
  data_type: "image",
  is_temporal: false,
  created_by: owner.id,
  archived_at: null,
};
const directory = {
  id: sourceId,
  dataset_id: datasetId,
  location_id: locationId,
  name: `路口 ${signed}`,
  config_revision: 3,
  enabled: true,
  mode: "inventory",
  relative_path: "数据//%2F/",
  node_id: "node-1",
  recursive: false,
  include_globs: ["*.[pP][nN][gG]"],
  exclude_globs: ["ignore/**"],
  bin_layout: null,
  ownership_mode: "reference",
  cache_policy: "on_demand",
  effective_cache_policy: "preview",
  location_cache_policy: "preview",
  policy_revision: 2,
  unregistered_at: null,
  agent_status: null,
  external_protection: {
    responsible_party: "归档组",
    recovery_method: "external_backup",
    recovery_reference: "B-17",
    recorded_at: timestamp,
    revision: 1,
    recorded_by_id: owner.id,
  },
};
const location = {
  id: locationId,
  kind: "s3",
  name: "远程存储",
  enabled: true,
  root_handle: "hidden",
};
const scan = {
  id: scanId,
  source_id: sourceId,
  source_revision: 2,
  status: "completed",
  phase: "validating",
  complete: true,
  generation: 1,
  async_job_id: jobId,
  error_code: null,
  counts: { processed_count: 8, file_count: 5, directory_count: 2, skipped_count: 1 },
  created_at: timestamp,
  completed_at: timestamp,
  initiator: "scheduled",
};
const registration = {
  id: registrationId,
  source_id: sourceId,
  scan_run_id: scanId,
  source_revision: 2,
  async_job_id: null,
  status: "completed",
  phase: "preflight",
  generation: 2,
  error_code: null,
  created_at: timestamp,
  completed_at: timestamp,
  initiator: "manual",
  ownership_mode: "reference",
  cache_policy: "preview",
  comparison_available: true,
  comparison_complete: true,
  registration_scope: "all_safe",
  counts: {
    indexed_count: 5,
    indexed_bytes: 2048,
    pending_count: 0,
    ready_count: 4,
    registered_count: 0,
    unchanged_count: 0,
    error_count: 1,
    preview_estimated_bytes: 0,
    preview_estimate_error_count: 1,
    hidden: 123,
  },
  periodic_sync_handoff: {
    handoff_status: "skipped",
    handoff_error: "schedule_revision_changed",
    handoff_done: true,
    api_key_id: "hidden",
    key_proof: "hidden",
  },
};
const schedule = {
  source_id: sourceId,
  enabled: true,
  revision: 3,
  interval_minutes: 1440,
  timezone: "Asia/Shanghai",
  actor_id: owner.id,
  state: "awaiting_review",
  new_file_policy: "pure_additions",
  last_checked_at: timestamp,
  last_started_at: timestamp,
  last_error: "configuration_changed",
  next_run_at: null,
  scan_id: scanId,
  registration_id: registrationId,
};
const ds = `/datasets/${datasetId}`;
const base = `/dataset-sources/${sourceId}`;
const scans = `${base}/scans`;
const single = `/dataset-scans/${scanId}`;
const reg = `${single}/registration`;
const result = `/dataset-registrations/${registrationId}`;
const plan = `${base}/sync-schedule`;
const store = `/storage-locations/${locationId}`;
const page = (items, total = null, next_cursor = null) => ({
  items,
  total,
  next_cursor,
  has_more: next_cursor !== null,
});
const resources = {
  [ds]: dataset,
  [base]: directory,
  [store]: location,
  [scans]: (p) => (p.has("active_only") ? page([]) : page([scan], 7)),
  [`${base}/active-registration`]: null,
  [single]: scan,
  [reg]: registration,
  [plan]: schedule,
};

function reader(overrides = {}, calls = []) {
  const responses = { ...resources, ...overrides };
  return async (...args) => {
    assert.equal(args.length, 1, "only metadata GETs are allowed");
    const { pathname, searchParams } = new URL(args[0], "https://server.invalid");
    calls.push(pathname);
    assert.ok(Object.hasOwn(responses, pathname), `unexpected read ${pathname}`);
    const response = responses[pathname];
    return typeof response === "function" ? response(searchParams) : response;
  };
}

function row(content, id) {
  const value = content.items.find((item) => item.id === id);
  assert.ok(value, `missing ${id}`);
  return value;
}

function choice(content, label) {
  const option = content.choices.find((item) => item.label === label);
  assert.ok(option, `missing ${label}`);
  return option.link;
}

function clean(content) {
  assert.doesNotMatch(JSON.stringify(content), /private\.invalid|hidden|signature=|key_proof/);
}

async function openScan(read = reader()) {
  const menu = await source(datasetId, sourceId).load(read, null, owner);
  return row(menu, "complete").link.load(read, null, owner);
}

test("source lists scope opaque cursors to the dataset, retain paths and reject another dataset's source", async () => {
  const route = sources(datasetId);
  const read = reader({
    "/dataset-sources": (p) => {
      assert.equal(p.get("dataset_id"), datasetId);
      if (!p.has("cursor")) return page([directory], 21, cursor);
      assert.equal(p.get("cursor"), cursor);
      return page([{ ...directory, relative_path: signed, unregistered_at: timestamp }]);
    },
  });
  const first = await route.load(read, null, owner);
  assert.equal(first.total, 21);
  assert.equal(first.items[0].values.path, directory.relative_path);
  assert.deepEqual(first.items[0].link, { kind: "source", datasetId, sourceId });
  clean(first);
  const next = await route.load(read, first.nextCursor, owner);
  assert.equal(next.total, null);
  assert.match(next.items[0].values.status, /注销/);
  clean(next);
  await assert.rejects(
    route.load(
      reader({ "/dataset-sources": page([{ ...directory, dataset_id: other }]) }),
      null,
      owner,
    ),
    /数据集/,
  );
  await assert.rejects(
    route.load(reader({ "/dataset-sources": page([directory], 1, cursor) }), cursor, owner),
    /格式/,
  );
});

test("direct and retained routes deny non-managers and recheck ownership and modality before reading source data", async () => {
  const nested = row(await openScan(), "results").link;
  for (const route of [sources(datasetId), source(datasetId, sourceId), nested]) {
    const calls = [];
    await assert.rejects(route.load(reader({}, calls), null, { ...owner, role: "employee" }), {
      status: 403,
    });
    assert.deepEqual(calls, []);
    await assert.rejects(
      route.load(reader({ [ds]: { ...dataset, created_by: other } }, calls), null, owner),
      { status: 403 },
    );
    assert.deepEqual(calls, [ds]);
    await assert.rejects(
      route.load(reader({ [ds]: { ...dataset, is_temporal: true } }), null, owner),
      /不支持/,
    );
  }
  await assert.rejects(source(datasetId, "../bad").load(reader(), null, owner), /ID/);
  await assert.rejects(
    source(datasetId, sourceId).load(reader({ [base]: { ...directory, id: other } }), null, owner),
    /不符/,
  );
  await assert.rejects(
    source(datasetId, sourceId).load(reader({ [store]: { ...location, id: other } }), null, owner),
    /位置/,
  );
  for (const overrides of [
    { [base]: { ...directory, dataset_id: other } },
    { [base]: { ...directory, location_id: other } },
    { [single]: { ...scan, source_id: other } },
    { [single]: { ...scan, id: other } },
    { [reg]: { ...registration, scan_run_id: other } },
    { [reg]: { ...registration, source_id: other } },
    { [reg]: { ...registration, id: other } },
    { [reg]: null },
  ]) {
    const calls = [];
    await assert.rejects(nested.load(reader(overrides, calls), null, owner), /来源|扫描|登记/);
    assert.ok(!calls.includes(`${result}/entries`));
  }
});

test("archived datasets retain history but hide and reject stale settings, including the lifecycle proof", async () => {
  const route = source(datasetId, sourceId);
  const menu = await route.load(reader(), null, owner);
  assert.deepEqual(row(menu, "location").link, { kind: "location", locationId });
  assert.deepEqual(row(menu, "samples").link, { kind: "samples", datasetId, sourceId });
  assert.equal(row(menu, "rules").facts.find((f) => f.label === "递归扫描").value, "否");
  assert.match(JSON.stringify(row(menu, "protection")), /归档组/);
  clean(menu);
  const archived = reader({ [ds]: { ...dataset, created_by: other, archived_at: timestamp } });
  const admin = { ...owner, role: "super_admin" };
  const retained = await route.load(archived, null, admin);
  assert.match(retained.summary, /归档/);
  assert.equal(
    (await row(retained, "history").link.load(archived, null, admin)).items[0].id,
    scanId,
  );
  for (const id of ["schedule", "impact"]) {
    assert.ok(!retained.items.some((entry) => entry.id === id));
    await assert.rejects(row(menu, id).link.load(archived, null, admin), /归档/);
  }
  const impact = {
    source_id: sourceId,
    expected_revision: 3,
    item_count: 10,
    project_count: 0,
    task_count: 22,
    annotation_count: 0,
    active_attempt_count: 1,
    preview_count: 0,
    preview_bytes: 0,
    measured_at: timestamp,
    proof: "hidden",
  };
  const result = await row(menu, "impact").link.load(
    reader({ [`${base}/lifecycle-impact`]: impact }),
    null,
    owner,
  );
  assert.equal(result.items.find((entry) => entry.values.label === "任务").values.value, "22");
  clean(result);
});

test("active scans and sync plans only lead to matching runs and real async jobs", async () => {
  const active = {
    ...scan,
    id: other,
    status: "running",
    complete: false,
    completed_at: null,
    counts: {},
  };
  const read = reader({
    [scans]: (p) => (p.has("active_only") ? page([active]) : page([scan])),
    [`/dataset-scans/${other}`]: active,
  });
  const menu = await source(datasetId, sourceId).load(read, null, owner);
  const run = await row(menu, "active").link.load(read, null, owner);
  assert.deepEqual(row(run, jobId).link, { kind: "job", id: jobId });
  assert.ok(!run.items.some((entry) => entry.id === "entries"));
  const route = row(menu, "schedule").link;
  const sync = await route.load(read, null, owner);
  assert.match(JSON.stringify(sync), /纯新增轮次自动登记/);
  assert.match(JSON.stringify(sync), /configuration_changed/);
  await assert.rejects(
    row(sync, "scan").link.load(reader({ [reg]: { ...registration, id: other } }), null, owner),
    /登记/,
  );
  await assert.rejects(
    route.load(reader({ [plan]: { ...schedule, source_id: other } }), null, owner),
    /来源/,
  );
  assert.match((await route.load(reader({ [plan]: null }), null, owner)).empty, /尚未配置/);
  const history = await row(menu, "history").link.load(read, null, owner);
  const filtered = await choice(history, "未完整扫描").load(
    reader({
      [scans]: (p) => {
        assert.equal(p.get("complete"), "false");
        assert.ok(!p.has("cursor"));
        return page([active], 1);
      },
    }),
    null,
    owner,
  );
  assert.equal(filtered.items[0].id, other);
  await assert.rejects(
    row(menu, "history").link.load(
      reader({ [scans]: page([{ ...scan, source_id: other }]) }),
      null,
      owner,
    ),
    /来源/,
  );
});

test("a scan observation, an existing registered item, and a verification receipt are independent facts", async () => {
  const detail = await openScan();
  assert.match(detail.summary, /配置已变化/);
  const route = row(detail, "entries").link;
  const observed = {
    path_digest: digest,
    relative_path: path,
    kind: "file",
    state: "observed",
    size_bytes: 0,
    content_verified: false,
    preview_state: "failed",
    registered_item_id: itemId,
    verified_content: null,
  };
  const verified = {
    ...observed,
    path_digest: nextDigest,
    registered_item_id: null,
    content_verified: true,
    relative_path: signed,
    verified_content: {
      sha256: sha,
      size_bytes: 0,
      width: 320,
      file_type: "image",
      media_type: "image/png",
      observation: "hidden",
      url: signed,
    },
  };
  const read = reader({ [`${single}/entries`]: page([observed, verified], 43, cursor) });
  const entries = await route.load(read, null, owner);
  assert.equal(entries.total, 43);
  assert.equal(entries.nextCursor, cursor);
  assert.match(entries.columns[0][1], /远程/);
  assert.equal(entries.items[0].values.path, path);
  assert.equal(entries.items[0].values.size, "0 B");
  assert.equal(entries.items[0].values.verified, "未核验");
  assert.deepEqual(entries.items[0].link, { kind: "sample", datasetId, itemId });
  assert.equal(entries.items[1].link, undefined);
  assert.equal(entries.items[1].values.verified, "已核验");
  assert.equal(entries.items[1].facts.find((f) => f.label === "SHA256").value, sha);
  clean(entries);
  await assert.rejects(
    route.load(
      reader({ [`${single}/entries`]: page([{ ...observed, registered_item_id: "../bad" }]) }),
      null,
      owner,
    ),
    /ID/,
  );
  const missing = await openScan(reader({ [reg]: null }));
  assert.ok(!missing.items.some((entry) => entry.id === "results"));
});

test("registration statistics preserve zero and failures; filtering and pagination use the current registration", async () => {
  const detail = await openScan();
  const summary = row(detail, "registration");
  assert.equal(summary.facts.find((f) => f.label === "本轮已登记").value, "0");
  assert.equal(summary.facts.find((f) => f.label === "扫描观测体量").value, "2 KiB");
  assert.match(JSON.stringify(summary), /schedule_revision_changed/);
  clean(detail);
  const entry = {
    path_digest: digest,
    relative_path: path,
    attempts: 2,
    state: "error",
    item_id: itemId,
    size_bytes: 15,
    error_code: "reference_content_changed",
    sha256: sha,
    preview_estimated_bytes: null,
    preview_error: `token=hidden`,
  };
  const read = reader({
    [`${result}/entries`]: (p) => {
      if (!p.has("state")) return page([entry], 5, cursor);
      assert.equal(p.get("state"), "error");
      if (p.has("cursor")) {
        assert.equal(p.get("cursor"), cursor);
        return page([entry]);
      }
      return page([entry], 2, cursor);
    },
  });
  const list = await row(detail, "results").link.load(read, null, owner);
  const route = choice(list, "异常");
  const filtered = await route.load(read, null, owner);
  assert.equal(filtered.total, 2);
  const next = await route.load(read, filtered.nextCursor, owner);
  assert.equal(next.total, null);
  assert.match(next.items[0].values.error, /reference_content_changed/);
  assert.deepEqual(next.items[0].link, { kind: "sample", datasetId, itemId });
  clean(next);
  const unpublished = await openScan(
    reader({ [reg]: { ...registration, comparison_complete: false } }),
  );
  assert.equal(row(unpublished, "changes").link, undefined);
  await assert.rejects(
    row(detail, "changes").link.load(
      reader({ [reg]: { ...registration, comparison_complete: false } }),
      null,
      owner,
    ),
    /尚未发布/,
  );
});

const change = {
  kind: "not_seen",
  reason: "not_enumerated",
  relative_path: path,
  path_digest: digest,
  before_item_id: itemId,
  before_revision_id: revisionId,
  before_sha256: sha,
  candidate_sha256: null,
  accepted_item_id: null,
  accepted_revision_id: null,
  can_accept_revision: false,
  can_revalidate: false,
  can_relocate: true,
  relocated_to_path: null,
  registration_state: null,
  error_code: null,
};
const comparison = {
  ...page([change], 8),
  complete: true,
  observed_at: timestamp,
  remaining_added_count: 2,
  counts: { added: 3, unchanged: 1, not_seen: 1, unreadable: 1, changed: 1, excluded: 1 },
};

test("comparison counts cover the whole run; scoped move candidates are neither accepted nor inferred from a path", async () => {
  const detail = await openScan();
  const candidatePath = `${result}/changes/${digest}/move-candidates`;
  const candidate = {
    relative_path: "新//%2F/车.png",
    path_digest: nextDigest,
    candidate_sha256: sha,
  };
  const read = reader({
    [`${result}/changes`]: (p) => {
      if (!p.has("kind")) return comparison;
      assert.equal(p.get("kind"), "not_seen");
      assert.equal(p.get("cursor"), null);
      return { ...comparison, total: 1 };
    },
    [candidatePath]: (p) =>
      p.get("cursor") === cursor ? page([candidate]) : page([candidate], 2, cursor),
  });
  const all = await row(detail, "changes").link.load(read, null, owner);
  const filtered = await choice(all, "本轮未见").load(read, null, owner);
  assert.equal(filtered.total, 1);
  assert.match(filtered.counts, /新增路径 3/);
  assert.match(filtered.summary, /待登记新增 2/);
  assert.match(filtered.items[0].values.outcome, /不代表删除/);
  const record = await filtered.items[0].link.load(read, null, owner);
  assert.deepEqual(row(record, "before").link, { kind: "sample", datasetId, itemId });
  const route = row(record, "moves").link;
  const candidates = await route.load(read, null, owner);
  assert.equal(candidates.items[0].values.path, candidate.relative_path);
  assert.equal(candidates.items[0].link, undefined);
  assert.equal((await route.load(read, candidates.nextCursor, owner)).total, null);
  await assert.rejects(
    route.load(
      reader({ [candidatePath]: page([{ ...candidate, candidate_sha256: digest }]) }),
      null,
      owner,
    ),
    /摘要/,
  );
  await assert.rejects(
    route.load(reader({ [reg]: { ...registration, generation: 3 } }), null, owner),
    /状态已变化/,
  );
  await assert.rejects(
    row(detail, "changes").link.load(
      reader({
        [`${result}/changes`]: { ...comparison, items: [{ ...change, path_digest: "../bad" }] },
      }),
      null,
      owner,
    ),
    /摘要/,
  );
});

test("accepted revisions keep both item identities; only available samples link and digest filters cannot drift", async () => {
  const menu = await source(datasetId, sourceId).load(reader(), null, owner);
  const revised = {
    ...change,
    kind: "changed",
    reason: "content_changed",
    accepted_item_id: other,
    accepted_revision_id: registrationId,
    can_relocate: false,
    candidate_sha256: nextDigest,
  };
  const revision = {
    acceptance_kind: "content_revision",
    acceptance_order: 2,
    accepted_at: timestamp,
    accepted_by_id: owner.id,
    created: false,
    item_available: true,
    item_id: other,
    path_digest: digest,
    previous_path_digest: digest,
    previous_revision_id: revisionId,
    registration_id: registrationId,
    revision_id: registrationId,
    revision_number: 2,
    scan_run_id: scanId,
    sha256: nextDigest,
  };
  const read = reader({
    [`${result}/changes`]: { ...comparison, items: [revised] },
    [`${base}/revisions`]: (p) => {
      assert.equal(p.get("path_digest"), digest);
      return page(
        [
          revision,
          {
            ...revision,
            item_available: false,
            item_id: itemId,
            revision_id: revisionId,
            revision_number: 1,
            acceptance_kind: "initial",
            previous_revision_id: null,
          },
        ],
        2,
      );
    },
  });
  const all = await row(await openScan(), "changes").link.load(read, null, owner);
  const detail = await all.items[0].link.load(read, null, owner);
  assert.equal(row(detail, "before").link.itemId, itemId);
  assert.equal(row(detail, "accepted").link.itemId, other);
  const route = row(detail, "revisions").link;
  const history = await route.load(read, null, owner);
  assert.equal(history.items[0].link.itemId, other);
  assert.equal(history.items[1].link, undefined);
  assert.match(JSON.stringify(history.items[1].facts), new RegExp(itemId));
  await assert.rejects(
    route.load(
      reader({ [`${base}/revisions`]: page([{ ...revision, path_digest: nextDigest }]) }),
      null,
      owner,
    ),
    /筛选/,
  );
  await assert.rejects(
    row(menu, "revisions").link.search.apply("../bad").load(reader(), null, owner),
    /摘要/,
  );
});
