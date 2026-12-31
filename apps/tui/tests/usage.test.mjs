import assert from "node:assert/strict";
import { test } from "node:test";
import { reclamation, usage, videoFailures } from "../src/features/usage.ts";

const admin = { role: "super_admin" };
const manager = { role: "project_admin" };
const employee = { role: "employee" };
const id = "00000000-0000-4000-8000-000000000001";
const job = "00000000-0000-4000-8000-000000000002";
const location = "00000000-0000-4000-8000-000000000003";
const peer = "00000000-0000-4000-8000-000000000004";
const attempt = "00000000-0000-4000-8000-000000000005";
const sample = "00000000-0000-4000-8000-000000000006";
const dataset = "00000000-0000-4000-8000-000000000007";
const now = "2026-11-09T13:00:00Z";
const cursor = "续页/+%?=&";
const signed = "https://private.invalid/path?X-Amz-Signature=private";
const base = `/storage/managed-original-retirements/${id}`;
const listing = "/storage/managed-original-reclamation";
const failures = "/storage/video-assets/failures";

function get(path, data, after = undefined) {
  return async (...args) => {
    assert.equal(args.length, 1, "must only issue a GET");
    const url = new URL(args[0], "https://server.invalid");
    assert.equal(url.pathname, path);
    assert.deepEqual(
      Object.fromEntries(url.searchParams),
      after === undefined ? {} : { limit: "20", ...(after && { cursor: after }) },
    );
    return data;
  };
}

async function denied(route, actor) {
  let reads = 0;
  await assert.rejects(
    route.load(
      () => {
        reads++;
      },
      null,
      actor,
    ),
    { status: 403 },
  );
  assert.equal(reads, 0);
}

function fact(row, name) {
  const field = row.facts.find((item) => item.label === name);
  assert.ok(field, name);
  return field.value;
}

function row(data, key) {
  const result = data.items.find((item) => item.id === key);
  assert.ok(result, key);
  return result;
}

function noSecrets(data) {
  assert.doesNotMatch(JSON.stringify(data), /private|internal\.invalid|hidden-key|\u001b/i);
}

const snapshot = {
  location_id: location,
  bucket_count: 2,
  measured_bucket_count: 1,
  total_size_bytes: null,
  total_object_count: null,
  inventory_job_id: job,
  inventory_status: "failed",
  uncovered_binding_purposes: ["datasets"],
  items: [
    {
      name: "media",
      role: "avatars",
      roles: ["avatars", "media-cache"],
      status: "stale",
      object_count: 0,
      total_size_bytes: 0,
      attempt_status: "failed",
      error: "object_listing_failed",
      measured_at: now,
      coverage: "complete",
      endpoint_url: signed,
    },
    {
      name: "data",
      role: "datasets",
      roles: ["datasets"],
      status: "unknown",
      object_count: null,
      total_size_bytes: null,
      attempt_status: "never",
      coverage: "none",
    },
  ],
  usage_schedule: {
    enabled: true,
    status: "paused",
    interval_hours: 4,
    next_due_at: null,
    last_started_at: now,
    pause_reason: "access_revoked",
  },
  breakdown: {
    coverage: "partial",
    sampled_size_bytes: 0,
    sampled_object_count: 0,
    total_size_bytes: null,
    conflict_object_count: 0,
    bucket_count: 2,
    measured_bucket_count: 1,
    measured_from: now,
    measured_through: now,
    has_stale_data: true,
    categories: [{ category: "unclassified", object_count: 0, size_bytes: 0 }],
  },
  accounting: {
    confirmed_added_bytes: 0,
    confirmed_removed_bytes: 1024,
    net_change_bytes: -1024,
    pending_operation_count: 0,
    unknown_operation_count: 1,
    producers: ["managed_original_creation", "avatar_removals"],
    projected_total_bytes: null,
  },
  reconciliation: {
    status: "partial",
    measured_at: now,
    bucket_count: 1,
    compared_object_count: 4,
    uncertain_object_count: 1,
    unexplained_object_count: 1,
    confirmed_change_bytes: 0,
    known_unexplained_change_bytes: -10,
    unexplained_change_bytes: null,
  },
};

test("usage is super-only; snapshot keeps stale zeros, partial coverage, signed changes and paused schedule distinct", async () => {
  await denied(usage(), manager);
  const data = await usage().load(get("/storage/buckets", snapshot), null, admin);
  assert.equal(row(data, "usage").values.amount, "未统计");
  assert.equal(fact(row(data, "usage"), "未覆盖写入用途"), "数据集原件");
  assert.deepEqual(row(data, "inventory").link, { kind: "job", id: job });
  assert.deepEqual(row(data, "usage").link, { kind: "location", locationId: location });
  assert.equal(fact(row(data, "schedule"), "启用"), "是");
  assert.match(fact(row(data, "schedule"), "暂停原因"), /权限.*access_revoked/);
  assert.equal(fact(row(data, "schedule"), "最近启动"), now);
  assert.equal(fact(row(data, "accounting"), "确认净变化"), "−1 KiB");
  assert.equal(fact(row(data, "accounting"), "确认减少"), "−1 KiB");
  assert.match(fact(row(data, "accounting"), "已接入计量"), /托管原件.*头像版本删除/);
  assert.equal(fact(row(data, "comparison"), "未解释净变化"), "未知");
  assert.equal(fact(row(data, "comparison"), "可核对部分未解释净变化"), "−10 B");
  assert.equal(fact(row(data, "comparison"), "已确认净变化"), "0 B");
  assert.equal(fact(row(data, "breakdown"), "含过期快照"), "是");
  const media = row(data, "bucket:media");
  assert.equal(media.values.status, "已过期");
  assert.equal(media.values.amount, "0 B");
  assert.equal(fact(media, "部署用途"), "头像、派生媒体");
  assert.match(fact(media, "失败原因"), /object_listing_failed/);
  assert.equal(fact(row(data, "bucket:data"), "对象数"), "未统计");
  noSecrets(data);
});

test("unmeasured classifications and a first baseline do not publish spurious zeroes or changes", async () => {
  const data = await usage().load(
    get("/storage/buckets", {
      ...snapshot,
      breakdown: { ...snapshot.breakdown, coverage: "none", measured_bucket_count: 0 },
      reconciliation: { ...snapshot.reconciliation, status: "no_baseline" },
      inventory_job_id: null,
      inventory_status: null,
      usage_schedule: { status: "off", enabled: false },
    }),
    null,
    admin,
  );
  assert.equal(row(data, "inventory").link, undefined);
  assert.equal(fact(row(data, "schedule"), "启用"), "否");
  assert.match(row(data, "comparison").values.status, /无前次可比/);
  assert.equal(row(data, "comparison").values.amount, "—");
  assert.doesNotMatch(JSON.stringify(data), /未归类/);
  await assert.rejects(
    usage().load(
      get("/storage/buckets", { ...snapshot, inventory_job_id: "bad/path" }),
      null,
      admin,
    ),
    /ID/,
  );
});

test("video failures allow project admins, preserve zero frame and chunk coordinates and omit worker diagnostics", async () => {
  await denied(videoFailures(), employee);
  const common = {
    asset_key: "hidden-key",
    dataset_item_id: sample,
    file_name: "街景.mp4",
    project_id: dataset,
    project_name: "北城",
    task_id: id,
    task_display_id: "T-1",
    updated_at: now,
  };
  const page = {
    items: [
      {
        ...common,
        asset_type: "frame",
        frame_index: 0,
        width: 256,
        format: "jpeg",
        error: `解码失败 ${signed}`,
      },
      { ...common, asset_type: "chunk", chunk_id: 0, error: "ffmpeg stderr\n/private/tmp" },
      {
        ...common,
        asset_type: "poster",
        task_id: null,
        project_id: null,
        error: "poster_extraction_failed",
      },
    ],
    total: 40,
    has_more: true,
    next_cursor: cursor,
  };
  const data = await videoFailures().load(get(failures, page, null), null, manager);
  assert.equal(data.total, 40);
  assert.equal(data.nextCursor, cursor);
  assert.equal(fact(data.items[0], "帧序号"), "0");
  assert.equal(fact(data.items[1], "分块编号"), "0");
  assert.match(data.items[0].values.error, /解码失败/);
  assert.match(data.items[2].values.error, /提取预览失败/);
  assert.deepEqual(data.items[0].link, { kind: "task", taskId: id, projectId: dataset });
  assert.equal(data.items[2].link, undefined);
  noSecrets(data);
  const next = await videoFailures().load(
    get(failures, { items: [], total: null, has_more: false, next_cursor: null }, cursor),
    cursor,
    admin,
  );
  assert.equal(next.total, null);
  assert.equal(next.nextCursor, null);
  await assert.rejects(videoFailures().load(get(failures, page, cursor), cursor, manager));
  await assert.rejects(
    videoFailures().load(
      get(failures, { ...page, items: [{ ...page.items[0], task_id: "../wrong" }] }, null),
      null,
      manager,
    ),
    /ID/,
  );
});

const assertion = {
  id,
  dataset_id: dataset,
  owner_type: "dataset_auxiliary",
  auxiliary_original_id: sample,
  dataset_item_id: null,
  asset_id: null,
  retired_at: now,
  policy_revision: 2,
  retain_until: null,
  effective_retain_until: null,
  indefinite_retention: true,
  peer_assertions: 2,
  declared_backup_holds: 1,
  declared_migration_holds: 0,
  size_bytes: null,
  identity_state: "unknown",
  status: "retained",
  policy_candidate: false,
  roots: {
    asset_locations: 0,
    dataset_items: 0,
    tasks: 0,
    task_dataset_links: 0,
    training_versions: 1,
    active_learning_roots: 0,
    ambiguous_legacy_tasks: 0,
  },
  blockers: ["declared_backup_hold", "object_presence_not_checked"],
  storage_ref: { object_key: "hidden-key" },
};
const preview = {
  scope: "registered_managed_original_retirement_assertions",
  unit: "retirement_assertion",
  execution_permission: false,
  reclaimable_bytes: null,
  coverage: { object_presence: "not_checked" },
  measured_at: now,
  counts: {
    total_assertions: 41,
    retained_assertions: 10,
    protected_assertions: 20,
    blocked_assertions: 11,
    policy_candidate_assertions: 1,
    known_asserted_bytes: 4096,
    unknown_size_assertions: 11,
    unknown_training_versions: 2,
    unknown_active_learning_rounds: 0,
  },
  items: [
    assertion,
    {
      ...assertion,
      id: peer,
      owner_type: "dataset_asset",
      auxiliary_original_id: null,
      dataset_item_id: sample,
      asset_id: attempt,
      size_bytes: 0,
    },
  ],
  has_more: true,
  next_cursor: cursor,
};
const retention = {
  retirement_id: id,
  policy_revision: 2,
  measured_at: now,
  coverage: "declared_requirements_only",
  execution_permission: false,
  summary: {
    retain_until: now,
    effective_retain_until: null,
    indefinite_retention: true,
    peer_assertions: 2,
    backup_holds: 1,
    migration_holds: 0,
  },
  holds: [
    {
      id: attempt,
      retirement_id: peer,
      kind: "backup",
      reference_code: "BK-01",
      reason: "保留 token=private",
      created_by: job,
      created_at: now,
      revision: 1,
      released_by: null,
      released_at: null,
      release_reason: null,
    },
  ],
  total_holds: 21,
  has_more: true,
  next_cursor: cursor,
};

async function records() {
  return reclamation().load(get(listing, preview, null), null, admin);
}

async function histories() {
  const route = row(await records(), id).link;
  return route.load(get(`${base}/retention`, retention, null), null, admin);
}

test("candidate counts are server totals, auxiliary identities stay distinct and misleading permissions are rejected", async () => {
  await denied(reclamation(), manager);
  const page = await records();
  assert.equal(page.total, 41);
  assert.equal(page.nextCursor, cursor);
  assert.equal(fact(row(page, "assertions"), "无法解析的训练快照"), "2");
  assert.match(fact(row(page, "assertions"), "可释放容量"), /未知/);
  assert.equal(fact(row(page, id), "辅助原件"), sample);
  assert.equal(fact(row(page, peer), "历史样本"), sample);
  assert.equal(fact(row(page, peer), "记录大小"), "0 B");
  assert.equal(fact(row(page, id), "策略候选"), "否");
  assert.match(fact(row(page, id), "条件 2"), /object_presence_not_checked/);
  noSecrets(page);
  for (const patch of [
    { execution_permission: true },
    { reclaimable_bytes: 0 },
    { scope: "other" },
    { items: [{ ...assertion, asset_id: id }] },
    { items: [{ ...assertion, id: "../wrong" }] },
  ]) {
    await assert.rejects(
      reclamation().load(get(listing, { ...preview, ...patch }, null), null, admin),
    );
  }
  const next = await reclamation().load(
    get(listing, { ...preview, has_more: false, next_cursor: null }, cursor),
    cursor,
    admin,
  );
  assert.equal(next.nextCursor, null);
});

test("reference audit is available even with no records; only recognized metrics and signed deltas are shown", async () => {
  const empty = {
    ...preview,
    counts: Object.fromEntries(Object.keys(preview.counts).map((key) => [key, 0])),
    items: [],
    has_more: false,
    next_cursor: null,
  };
  const page = await reclamation().load(get(listing, empty, null), null, admin);
  assert.equal(page.total, 0);
  const route = row(page, "assertions").link;
  await denied(route, manager);
  const data = await route.load(
    get("/storage/managed-original-reference-reconciliation", {
      status: "failed",
      measured_at: now,
      last_success_at: now,
      error_code: "reference_reconciliation_failed",
      async_job_id: job,
      counts: { physical_groups: 2, private: 67 },
      unknown: { unknown_training_versions: 0, unknown_reference_aliases: 1 },
      deltas: [
        { metric: "physical_groups", before: 5, after: 2, change: -3 },
        { metric: "private", before: 0, after: 67, change: 67 },
      ],
    }),
    null,
    admin,
  );
  assert.match(data.summary, /保留结果/);
  assert.deepEqual(row(data, "audit").link, { kind: "job", id: job });
  assert.equal(row(data, "physical_groups").values.change, -3);
  assert.equal(row(data, "unknown_training_versions").values.value, 0);
  noSecrets(data);
});

test("group holds can belong to a peer, but retention responses must match the selected anchor", async () => {
  const route = row(await records(), id).link;
  await denied(route, manager);
  const data = await histories();
  assert.equal(data.total, 21);
  assert.equal(data.nextCursor, cursor);
  assert.equal(fact(row(data, "policy"), "共同保护至"), "无限期保护");
  assert.equal(fact(row(data, attempt), "登记记录"), peer);
  noSecrets(data);
  const peerLink = row(data, attempt).link;
  await denied(peerLink, manager);
  const path = `/storage/managed-original-retirements/${peer}/retention`;
  await assert.rejects(peerLink.load(get(path, retention, null), null, admin), /不符/);
  const peerPage = await peerLink.load(
    get(path, { ...retention, retirement_id: peer }, null),
    null,
    admin,
  );
  assert.equal(row(peerPage, attempt).link, undefined);
  const next = await route.load(
    get(
      `${base}/retention`,
      { ...retention, holds: [], has_more: false, next_cursor: null },
      cursor,
    ),
    cursor,
    admin,
  );
  assert.equal(next.total, 21);
  assert.equal(next.nextCursor, null);
});

const commonHistory = {
  retirement_id: id,
  measured_at: now,
  max_bytes: 5368709120,
  timeout_seconds: 60,
  total: 21,
  next_cursor: cursor,
  has_more: true,
};
const pending = {
  id: attempt,
  async_job_id: job,
  requested_at: now,
  started_at: null,
  completed_at: null,
  cancel_requested_at: null,
  error_code: null,
  expected_size_bytes: 0,
  status: "pending",
  outcome: null,
  unsettled_operation: true,
};

test("changing scope starts a new history, blocks unavailable active jobs, and retains eligibility on an empty page", async () => {
  const { choices } = await histories();
  const route = choices.find((item) => item.label.includes("核验")).link;
  await denied(route, manager);
  const verify = {
    ...commonHistory,
    scope: "registered_retirement_assertion_only",
    execution_permission: false,
    can_start: false,
    blockers: ["verification_active", "verification_job_unavailable"],
    items: [
      {
        ...pending,
        context_matches: false,
        expected_sha256: "a".repeat(64),
        observed_sha256: null,
        observed_size_bytes: null,
      },
    ],
  };
  const path = `${base}/verifications`;
  const data = await route.load(get(path, verify, null), null, admin);
  assert.equal(row(data, attempt).link, undefined);
  assert.equal(fact(row(data, attempt), "当前上下文匹配"), "否");
  assert.equal(fact(row(data, attempt), "预期大小"), "0 B");
  assert.equal(fact(row(data, attempt), "观测大小"), "—");
  assert.match(fact(row(data, "conditions"), "条件 2"), /verification_job_unavailable/);
  const next = await route.load(
    get(
      path,
      {
        ...verify,
        items: [],
        total: null,
        has_more: false,
        next_cursor: null,
        blockers: ["historical_content_unverified"],
      },
      cursor,
    ),
    cursor,
    admin,
  );
  assert.equal(next.total, null);
  assert.match(fact(row(next, "conditions"), "条件 1"), /历史摘要/);
  for (const patch of [
    { retirement_id: peer },
    { scope: "other" },
    { execution_permission: true },
  ]) {
    await assert.rejects(route.load(get(path, { ...verify, ...patch }, null), null, admin));
  }
});

test("reclaim history separates intent, absence and unsettled operations and links only the async job", async () => {
  const { choices } = await histories();
  const route = choices.find((item) => item.label.includes("回收")).link;
  await denied(route, manager);
  const history = {
    ...commonHistory,
    can_preview: false,
    blockers: ["reclaim_location_not_stopped"],
    items: [
      {
        ...pending,
        status: "unknown",
        phase: "delete_intent",
        outcome: "unknown",
        error_code: "reclaim_delete_unknown",
        creation_id: sample,
        location_id: location,
        version_id: "v//9%2F+",
        retry_of_id: peer,
        delete_started: true,
        absence_proven: false,
        impact_token: "private",
      },
    ],
  };
  const path = `${base}/reclaims`;
  const data = await route.load(get(path, history, null), null, admin);
  assert.match(fact(row(data, "conditions"), "条件 1"), /尚未停止/);
  const item = row(data, attempt);
  assert.deepEqual(item.link, { kind: "job", id: job });
  assert.equal(fact(item, "已证实缺失"), "否");
  assert.equal(fact(item, "操作收尾待确认"), "是");
  assert.equal(fact(item, "远程版本标识"), "v//9%2F+");
  assert.match(fact(item, "错误原因"), /删除结果待确认/);
  noSecrets(data);
  const next = await route.load(
    get(
      path,
      {
        ...history,
        items: [{ ...history.items[0], async_job_id: null, version_id: signed }],
        total: null,
        has_more: false,
        next_cursor: null,
      },
      cursor,
    ),
    cursor,
    admin,
  );
  assert.equal(row(next, attempt).link, undefined);
  noSecrets(next);
  await assert.rejects(
    route.load(get(path, { ...history, retirement_id: peer }, null), null, admin),
    /不符/,
  );
});
