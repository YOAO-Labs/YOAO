import assert from "node:assert/strict";
import { test } from "node:test";
import { sample, samples } from "../src/features/samples.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const datasetId = id(1);
const itemId = id(2);
const sourceId = id(3);
const locationId = id(4);
const sceneId = id(5);
const actor = { id: id(6), role: "employee", edition: "team" };
const owner = { ...actor, role: "project_admin" };
const other = id(7);
const base = `/datasets/${datasetId}`;
const single = `${base}/items/${itemId}`;
const cursor = "+A/!=&%?中文";
const secret = "https://hidden.invalid/content?X-Amz-Signature=private";
const dataset = {
  id: datasetId,
  data_type: "image",
  is_temporal: false,
  created_by: actor.id,
  archived_at: null,
};
const image = {
  id: itemId,
  dataset_id: datasetId,
  file_name: "工地 01.jpg",
  file_type: "image",
  file_path: "private-internal/object/key",
  file_size: 0,
  content_hash: "0".repeat(32),
  file_url: secret,
  thumbnail_url: secret,
  original_identity_path: "/api/v1/internal/identity",
  width: 1920,
  height: 1080,
  metadata: { arbitrary: { path: "private-internal" } },
  created_at: "2026-01-10T20:30:00Z",
  availability: {
    state: "unverified",
    reason_code: "not_verified",
    source_id: null,
    allowed_actions: [],
  },
};
const reference = {
  ...image,
  file_path: `__aap_reference__/${itemId}/${"a".repeat(64)}`,
  metadata: {
    source_revision_number: 2,
    source_revision_id: id(9),
    previous_source_item_id: other,
    storage_relative_path: "街景//./%2F/工地 01.jpg",
    token: "private-internal",
  },
  availability: {
    state: "preview_only",
    reason_code: "agent_offline",
    observed_at: "2026-01-10T20:30:00Z",
    source_name: `站点 A ${secret}`,
    source_id: sourceId,
    location_id: locationId,
    allowed_actions: [
      "manage_source",
      "view_location",
      "read_preview",
      "read_original",
      "private-internal",
    ],
    preview_available: true,
    original_cache_recorded: true,
    original_cache_recorded_at: "2026-01-11T10:10:00Z",
    original_cache_expires_at: "2026-01-12T10:10:00Z",
    agent_status: {
      agent_name: "相机 Agent",
      state: "offline",
      site_name: "工厂",
      reason_code: "agent_offline",
      last_seen: null,
      measured_at: "2026-01-11T20:20:00Z",
    },
  },
};
const page = (items, total = null, next_cursor = null) => ({
  items,
  total,
  next_cursor,
  has_more: next_cursor !== null,
});
const denied = () => assert.fail("unexpected request");
function get(responses) {
  return async (...args) => {
    assert.equal(args.length, 1, "metadata reads must not send a body");
    const { pathname, searchParams } = new URL(args[0], "https://server.invalid");
    assert.ok(Object.hasOwn(responses, pathname), `unexpected resource: ${pathname}`);
    const data = responses[pathname];
    return typeof data === "function" ? data(Object.fromEntries(searchParams)) : data;
  };
}
function choose(content, label) {
  const selected = content.choices.find((c) => c.label === label);
  assert.ok(selected, `missing choice: ${label}`);
  return selected.link;
}
function clean(content) {
  assert.doesNotMatch(
    JSON.stringify(content),
    /private|hidden\.invalid|__aap_reference__|\/api\/v1|\u001b/i,
  );
}
const inspect = (item, user = owner) =>
  sample(datasetId, itemId).load(get({ [single]: item }), null, user);

test("source-scoped list forwards opaque cursors and combines filename, media, extension and two-sided dimensions", async () => {
  const queries = [];
  const read = get({
    [`${base}/items`]: (params) => {
      queries.push(params);
      return params.cursor ? page([reference]) : page([reference], 45, cursor);
    },
  });
  const first = samples(datasetId, sourceId).search.apply(" 甲 & 乙 ");
  const list = await first.load(read, null, owner);
  assert.equal(list.total, 45);
  assert.equal(list.nextCursor, cursor);
  assert.deepEqual(list.items[0].link, { kind: "sample", itemId, datasetId });
  assert.equal(list.items[0].values.size, "0 B");
  assert.equal(list.items[0].values.revision, "2");
  clean(list);
  const later = await first.load(read, list.nextCursor, owner);
  assert.equal(later.total, null);
  assert.equal(later.nextCursor, null);
  assert.equal(queries[1].cursor, cursor);
  assert.equal(queries[1].include_total, "false");
  let result = await choose(later, "图片").load(read, null, owner);
  for (const [key, text] of [
    ["扩展名", ".JPeG"],
    ["宽度", "400-1920"],
    ["高度", "-1024"],
  ]) {
    const input = choose(result, key + "筛选");
    result = await input.search.apply(text).load(read, null, owner);
  }
  assert.deepEqual(queries.at(-1), {
    source_id: sourceId,
    search: "甲 & 乙",
    media_type: "image",
    extension: "jpg",
    min_width: "400",
    max_width: "1920",
    max_height: "1024",
    limit: "20",
    include_total: "true",
  });
  await choose(result, "尺寸未知").load(read, null, owner);
  assert.equal(queries.at(-1).dimension_state, "unknown");
  assert.ok(!("max_width" in queries.at(-1)) && !("max_height" in queries.at(-1)));
  await choose(result, "清除全部筛选").load(
    get({
      [`${base}/items`]: (q) => {
        assert.deepEqual(Object.keys(q).sort(), ["include_total", "limit"]);
        return page([], 0);
      },
    }),
    null,
    owner,
  );
  for (const bad of ["0", "10000001-", "20-10"]) {
    await assert.rejects(
      choose(result, "宽度筛选").search.apply(bad).load(denied, null, owner),
      /尺寸/,
    );
  }
  await assert.rejects(
    choose(result, "扩展名筛选").search.apply("jpg&limit=1").load(denied, null, owner),
    /扩展名/,
  );
});

test("saved views replace, never merge, and send only whitelisted filters across pages", async () => {
  const filters = {
    search: "车辆 01",
    scene_id: sceneId,
    source_id: sourceId,
    media_type: "image",
    dimension_state: "known",
    extension: "jpg",
    availability: "preview_only",
    min_width: 400,
    max_width: 1920,
    min_height: 60,
    max_height: 1080,
  };
  const view = {
    id: id(10),
    dataset_id: datasetId,
    name: `已保存 ${secret}`,
    query_schema_version: 1,
    query: { ...filters, token: "private", cursor: "private", limit: 200 },
    created_at: "2026-01-01",
    updated_at: "2026-01-22",
  };
  const list = await samples(datasetId)
    .search.apply("旧条件")
    .load(get({ [`${base}/items`]: page([], 0) }), null, actor);
  assert.equal(list.total, 0);
  const route = choose(list, "个人视图");
  const load = (v) => route.load(get({ [`${base}/saved-views`]: { items: [v] } }), null, actor);
  const saved = await load(view);
  clean(saved);
  assert.match(JSON.stringify(saved.items[0].facts), /400-1920/);
  const applied = saved.items[0].link;
  assert.equal(applied.search.value, filters.search);
  for (const position of [null, cursor]) {
    const result = await applied.load(
      get({
        [`${base}/items`]: (q) => {
          const expected = { ...filters, limit: 20, include_total: position == null };
          if (position) expected.cursor = position;
          assert.deepEqual(
            q,
            Object.fromEntries(
              Object.entries(expected).map(([key, value]) => [key, String(value)]),
            ),
          );
          return page([], 0);
        },
      }),
      position,
      actor,
    );
    clean(result);
    assert.match(result.summary, /已保存/);
  }
  await assert.rejects(load({ ...view, dataset_id: other }), /数据集/);
  await assert.rejects(load({ ...view, query: { source_id: "../source" } }), /ID/);
  await assert.rejects(
    load({ ...view, query: { dimension_state: "unknown", min_width: 10 } }),
    /尺寸/,
  );
  await assert.rejects(load({ ...view, query_schema_version: 2 }), /版本/);
});

test("source, full dataset observations and paged scenes apply independently of the sample page", async () => {
  const source = {
    id: sourceId,
    name: "街景",
    location_id: locationId,
    enabled: false,
    unregistered_at: null,
  };
  const workbench = {
    dataset_id: datasetId,
    projects: [],
    availability_counts: { verified: 0, preview_only: 32 },
    sources: [source],
  };
  const scene = { id: sceneId, display_id: "S-01", name: "交叉路口" };
  const read = get({ [`${base}/workbench`]: workbench, [`${base}/items`]: page([], 0) });
  const initial = await samples(datasetId).load(read, null, owner);
  const sources = await choose(initial, "来源筛选").load(read, null, owner);
  assert.equal(sources.items[0].values.status, "已停用");
  const bySource = await sources.items[0].link.load(read, null, owner);
  const stats = await choose(bySource, "原件状态与全量统计").load(read, null, owner);
  assert.equal(stats.items.find((row) => row.id === "verified").values.total, 0);
  const state = stats.items.find((row) => row.id === "preview_only");
  assert.equal(state.values.total, 32);
  const byState = await state.link.load(read, null, owner);
  const options = choose(byState, "场景筛选").search.apply(" 交叉 ");
  const first = await options.load(
    get({
      [`${base}/scene-options`]: (q) => {
        assert.equal(q.search, "交叉");
        assert.ok(!("selected_id" in q));
        return { ...page([{ ...scene, id: other }], 31, cursor), selected: null };
      },
    }),
    null,
    owner,
  );
  const next = await options.load(
    get({
      [`${base}/scene-options`]: (q) => {
        assert.equal(q.cursor, cursor);
        assert.equal(q.search, "交叉");
        return { ...page([scene]), selected: null };
      },
    }),
    first.nextCursor,
    owner,
  );
  const selected = await next.items[0].link.load(
    get({
      [`${base}/items`]: (q) => {
        assert.equal(q.scene_id, sceneId);
        assert.equal(q.source_id, sourceId);
        assert.equal(q.availability, "preview_only");
        assert.ok(!("search" in q) && !("cursor" in q));
        return page([], 0);
      },
    }),
    null,
    owner,
  );
  const sceneRoute = choose(selected, "场景筛选");
  const current = await sceneRoute.load(
    get({
      [`${base}/scene-options`]: (q) => {
        assert.equal(q.selected_id, sceneId);
        return { ...page([], 0), selected: scene };
      },
    }),
    null,
    owner,
  );
  assert.equal(current.items.length, 0);
  assert.equal(current.total, 0);
  assert.match(current.summary, /交叉路口/);
  await assert.rejects(
    sceneRoute.load(
      get({ [`${base}/scene-options`]: { ...page([]), selected: { ...scene, id: other } } }),
      null,
      owner,
    ),
    /场景/,
  );
  await assert.rejects(
    choose(initial, "来源筛选").load(
      get({ [`${base}/workbench`]: { ...workbench, dataset_id: other } }),
      null,
      owner,
    ),
    /数据集/,
  );
});

test("inspector separates cache, preview, historical state, source and Agent without exposing private locators", async () => {
  const detail = await inspect(reference);
  clean(detail);
  const data = Object.fromEntries(detail.items.map(({ values }) => [values.label, values.value]));
  assert.equal(data.完整缓存已登记, "是");
  assert.equal(data.缓存到期时间, reference.availability.original_cache_expires_at);
  assert.equal(data.预览可用, "是");
  assert.match(data.核验说明, /agent_offline/);
  assert.equal(data.连接状态, "离线");
  assert.equal(data.最后心跳, "—");
  assert.equal(data.修订ID, id(9));
  assert.equal(data.上一修订样本ID, other);
  assert.equal(data["来源内相对路径（非本机）"], reference.metadata.storage_relative_path);
  assert.equal(data.媒体信息, "1920×1080");
  assert.deepEqual(choose(detail, "查看来源"), { kind: "source", datasetId, sourceId });
  assert.deepEqual(choose(detail, "查看存储位置"), { kind: "location", locationId });
  const hidden = await inspect(
    {
      ...reference,
      availability: {
        ...image.availability,
        state: "changed",
        reason_code: "content_change_requires_review",
      },
    },
    actor,
  );
  assert.doesNotMatch(JSON.stringify(hidden), /查看来源|备用来源|查看存储位置|街景|托管上传/);
  const ordinary = await inspect(image, actor);
  clean(ordinary);
  assert.match(JSON.stringify(ordinary), /0 B/);
  assert.match(JSON.stringify(ordinary), /否/);
  assert.doesNotMatch(JSON.stringify(ordinary), /备用来源/);
});

test("video publication, flat reference receipt and point cloud summaries whitelist media facts, not errors or metadata blobs", async () => {
  const video = {
    ...image,
    file_type: "video",
    width: null,
    height: null,
    metadata: {
      video: {
        width: 1280,
        height: 720,
        fps: 29.97,
        frame_count: 0,
        duration_ms: 1500,
        codec: "h264",
        playback_codec: "avc1",
        playback_path: "private-internal",
        poster_frame_path: secret,
        frame_timetable_frame_count: 0,
        probe_error: "video_decoder_format_unsupported",
        playback_error: "private logs",
        frame_timetable_error: "private logs",
        poster_error: "private logs",
      },
    },
  };
  const result = await inspect(video, actor);
  clean(result);
  const output = JSON.stringify(result);
  for (const field of [
    "1280×720",
    "29.97fps",
    "0 帧",
    "h264",
    "1.5",
    "视频封装格式不受支持",
    "播放副本生成失败",
    "帧时间表生成失败",
    "封面生成失败",
  ])
    assert.ok(output.includes(field), field);
  const flat = await inspect({
    ...reference,
    file_type: "video",
    metadata: { duration_seconds: 0, fps: 25, codec: "vp9", container: "webm" },
  });
  assert.match(JSON.stringify(flat), /25fps · vp9/);
  const cloud = await inspect({
    ...image,
    file_type: "point_cloud",
    metadata: {
      point_count: 0,
      point_cloud_format: "pcd",
      point_fields: ["x", "y", "z", secret],
      attributes: { key: "private" },
    },
  });
  clean(cloud);
  assert.match(JSON.stringify(cloud), /pcd · 0 点/);
  assert.match(JSON.stringify(cloud), /x、y、z/);
});

test("replicas and candidates keep distinct parent semantics and recheck authority on every page", async () => {
  const root = `/dataset-items/${itemId}`;
  const physical = {
    source_id: id(12),
    source_name: "北区",
    location_id: id(13),
    location_name: `备份 ${secret}`,
    location_kind: "agent",
    site_id: id(14),
    site_name: "分站",
    agent_id: id(15),
    agent_state: "pending",
  };
  const grant = {
    ...physical,
    id: id(16),
    item_id: itemId,
    replica_item_id: other,
    replica_asset_id: id(17),
    priority: 0,
    created_at: "2026-01-01",
  };
  const target = { ...physical, item_id: id(18), asset_id: id(19) };
  const scoped = { [base]: dataset, [single]: reference };
  const linkedPath = `${root}/reference-replicas`;
  const candidatePath = `${root}/reference-replica-candidates`;
  const route = choose(await inspect(reference), "备用来源");
  const linked = await route.load(
    get({ ...scoped, [linkedPath]: page([grant], 21, cursor) }),
    null,
    owner,
  );
  clean(linked);
  assert.deepEqual(linked.items[0].link, { kind: "sample", datasetId, itemId: other });
  assert.equal(linked.items[0].values.priority, 0);
  assert.equal(linked.items[0].values.agent, "待配对");
  assert.equal(linked.total, 21);
  const later = await route.load(
    get({
      ...scoped,
      [linkedPath]: (q) => {
        assert.equal(q.cursor, cursor);
        return page([]);
      },
    }),
    linked.nextCursor,
    owner,
  );
  assert.equal(later.total, null);
  const candidates = choose(linked, "候选备用来源");
  const list = await candidates.load(
    get({ ...scoped, [candidatePath]: page([target], 1) }),
    null,
    owner,
  );
  assert.deepEqual(list.items[0].link, { kind: "sample", datasetId, itemId: target.item_id });
  assert.match(JSON.stringify(list.items[0].facts), new RegExp(target.asset_id));
  assert.doesNotMatch(JSON.stringify(list.items), /优先级/);
  clean(list);
  await assert.rejects(route.load(denied, cursor, actor), { status: 403 });
  await assert.rejects(
    route.load(get({ [base]: { ...dataset, created_by: other } }), null, owner),
    { status: 403 },
  );
  await assert.rejects(route.load(get({ ...scoped, [single]: image }), cursor, owner), {
    status: 403,
  });
  await assert.rejects(
    route.load(
      get({
        ...scoped,
        [single]: {
          ...reference,
          availability: { ...reference.availability, allowed_actions: [] },
        },
      }),
      null,
      owner,
    ),
    { status: 403 },
  );
  await assert.rejects(
    route.load(get({ ...scoped, [linkedPath]: page([{ ...grant, item_id: other }]) }), null, owner),
    /备用来源/,
  );
  await assert.rejects(
    candidates.load(
      get({ ...scoped, [candidatePath]: page([{ ...target, item_id: itemId }]) }),
      null,
      owner,
    ),
    /备用来源/,
  );
  const archived = { ...dataset, archived_at: "2026-01-20" };
  const historical = await route.load(
    get({ ...scoped, [base]: archived, [linkedPath]: page([grant]) }),
    null,
    owner,
  );
  assert.ok(!historical.choices.some((c) => c.label.includes("候选")));
  await assert.rejects(candidates.load(get({ [base]: archived }), null, owner), { status: 403 });
});

test("invalid and wrong-scope identities or cursors do not yield sample links", async () => {
  for (const route of [samples("../x"), samples(datasetId, "?"), sample(datasetId, "../x")]) {
    await assert.rejects(route.load(denied, null, actor), /ID/);
  }
  await assert.rejects(inspect({ ...image, id: other }), /请求不符/);
  await assert.rejects(inspect({ ...image, dataset_id: other }), /请求不符/);
  await assert.rejects(
    inspect({ ...reference, file_path: reference.file_path.replace(itemId, other) }),
    /引用身份/,
  );
  const load = (data, scope) =>
    samples(datasetId, scope).load(get({ [`${base}/items`]: data }), cursor, actor);
  await assert.rejects(load(page([{ ...image, dataset_id: other }])), /数据集/);
  await assert.rejects(load(page([reference]), other), /样本来源/);
  await assert.rejects(load(page([], null, cursor)), /数据格式/);
  const error = Object.assign(new Error("失权"), { status: 403 });
  await assert.rejects(
    samples(datasetId).load(
      async () => {
        throw error;
      },
      null,
      actor,
    ),
    { status: 403 },
  );
});
