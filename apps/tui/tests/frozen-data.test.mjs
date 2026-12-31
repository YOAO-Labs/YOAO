import assert from "node:assert/strict";
import test from "node:test";
import { frozenData, trainingData } from "../src/features/frozen-data.ts";

const project = "a0000000-0000-4000-8000-000000000001";
const stream = "b0000000-0000-4000-8000-000000000002";
const target = "c0000000-0000-4000-8000-000000000003";
const baseline = "d0000000-0000-4000-8000-000000000004";
const task = "e0000000-0000-4000-8000-000000000005";
const other = "f0000000-0000-4000-8000-000000000006";
const actor = { id: other, role: "project_admin", edition: "team" };
const access = { projectId: project, isManager: true, capabilities: ["project.manage"] };
const root = `/projects/${project}/training-datasets`;
const base = `${root}/${target}/insights`;
const prior = `${root}/${baseline}/insights`;
const cursor = "+ /?%=&令牌";
const sha = "a".repeat(64);
const created = "2026-01-01T00:00:00.123Z";
const leak = "https://address.invalid/path?token=private";
const clean = (result) =>
  assert.doesNotMatch(JSON.stringify(result), /address.invalid|private|internal-key|\u001b/);
const end = { has_more: false, next_cursor: null };
const more = { has_more: true, next_cursor: cursor };
const supported = { supported: true, reason: null };
const capabilities = {
  create_version: supported,
  qualified_training: { supported: false, reason: `不支持 ${leak}` },
  task_statistics: supported,
  overview_statistics: supported,
  sample_preview: supported,
  semantic_comparison: supported,
};
const profile = {
  task: "detect",
  media_type: "image",
  source_media_type: "image",
  format: "ultralytics-yolo",
  geometry: "normalized-bbox",
  bridge: "ultralytics-bbox-1",
  schema: 1,
};
const ready = {
  id: target,
  project_id: project,
  name: "路口 + A",
  task: "detect",
  task_dataset_id: stream,
  version_ordinal: 2,
  status: "ready",
  contract_profile: profile,
  media_type: "image",
  source_media_type: "image",
  format: profile.format,
  class_count: 1,
  creator_id: other,
  parent_id: baseline,
  async_job_id: task,
  snapshot_digest: sha,
  package_sha256: sha,
  annotation_scope: { password: "private" },
  summary: { samples: 0, eligible: 1, key: "internal-key" },
  progress_pct: 100,
  size_bytes: 0,
  created_at: created,
  completed_at: created,
  error_code: null,
  error_message: null,
};
const taskDataset = {
  id: stream,
  project_id: project,
  task: "detect",
  latest_ready_version: ready,
  status_counts: { ready: 1, failed: 1, cancelled: 0, pending: 0, running: 0 },
  version_count: 2,
  pending_membership_count: 1,
  capabilities,
};
const groups = { items: [taskDataset], pending_membership_count: 1, unrecognized_version_count: 1 };
const sample = {
  version_id: target,
  task_id: task,
  included: true,
  exclusion_reason: null,
  issue: null,
  sha256: sha,
  label_sha256: sha,
  split: "val",
  width: 640,
  height: 480,
  size_bytes: 2048,
  instances: 2,
  is_negative: false,
  explicit_negative: false,
  class_ids: [0],
  media_state: "unchecked",
  media_checked_at: null,
};
const cls = {
  index: 0,
  name: `行人 ${leak}`,
  train_images: 0,
  val_images: 1,
  train_instances: 0,
  val_instances: 2,
};
const validation = {
  manifest_digest: sha,
  semantic_digest: null,
  evaluation_multiset_digest: null,
  ordered_classes_digest: sha,
  raw_contract_digest: null,
  comparison_identity: null,
};
const axis = [{ key: "0", label: "0–1", lower: 0, upper: 1 }];
const map = {
  x_bins: axis,
  y_bins: axis,
  counts: [[0]],
  unit: "instances",
  population: 0,
  unknown_members: 1,
};
const partition = {
  images: 0,
  instances: 0,
  negatives: 0,
  explicit_negatives: 0,
  unknown_labels: 0,
};
const overview = {
  version_id: target,
  task: "detect",
  schema_version: 7,
  status: "partial",
  input_digest: sha,
  snapshot_digest: sha,
  manifest_digest: sha,
  adapter: { id: "detection", revision: 1 },
  contract_profile: profile,
  capabilities,
  counts: {
    images: 1,
    instances: 0,
    known_label_images: 0,
    observed_classes: 0,
    unique_contents: 0,
    duplicate_images: 0,
    negatives: 0,
    explicit_negatives: 0,
    negative_confirmation_unknown: 0,
    frozen_unpacked_images: 0,
  },
  splits: { train: partition, val: { ...partition, images: 1, unknown_labels: 1 } },
  classes_total: 1,
  observations: {
    unknown_contents: 1,
    unknown_labels: 1,
    classes_with_no_known_validation_instances: 1,
    classes_with_no_known_train_instances: 1,
  },
  evidence: {
    analyzed_members: 0,
    unknown_label_members: 1,
    known_instances: 0,
    geometry_unknown_members: 1,
  },
  media: { verified: 0, unavailable: 1, unchecked: 0, last_checked_at: created },
  preparation: { recorded: false, summary: null, issues: 0 },
  validation,
  dimensions: {
    known: 1,
    unknown: 0,
    min_width: 640,
    min_height: 480,
    max_width: 640,
    max_height: 480,
  },
  dimension_bins: [{ key: "medium", label: "640–1279 px", train: 0, val: 1 }],
  box_area_bins: [],
  task_statistics: {
    task: "detect",
    image_dimensions: {
      ...map,
      counts: [[1]],
      population: 1,
      unknown_members: 0,
      unit: "member_images",
    },
    box_centers: map,
    box_dimensions: map,
    objects_per_member: {
      analyzed_members: 0,
      unknown_label_members: 1,
      bins: [{ key: "0", label: "0", count: 0 }],
    },
  },
};
const result = {
  version_id: target,
  baseline_id: baseline,
  status: "partial",
  source_comparison_status: "unavailable",
  baseline_members: 3,
  target_members: 1,
  count_unit: "unique_contents",
  overlapping_changes: true,
  counts: {
    added: 0,
    removed: 1,
    multiplicity_changed: 0,
    split_changed: 0,
    unknown: 1,
    labels_changed: 0,
    task_ids_changed: 0,
    reintroduced: 0,
    unchanged: 0,
    source_unknown: 1,
    source_evidence_updated: 0,
    source_relation_changed: 0,
  },
  classes_added: 0,
  classes_removed: 0,
  class_order_changed: false,
  class_encoding_changed: false,
  semantic_unchanged_label: "训练语义未变化",
  evaluation_benchmark_changed: null,
  semantic_validation_changed: false,
  validation_comparison_basis: "canonical-profile-validation-1",
  raw_contract_changed: true,
  baseline_validation: validation,
  target_validation: validation,
};

const load = (route, read, anchor = null) => route.load(read, anchor, actor, access);
function request(path, response, params = {}) {
  return async (...args) => {
    assert.equal(args.length, 1, "all reads are GET");
    const url = new URL(args[0], "https://test.invalid");
    assert.equal(url.pathname, path);
    for (const [key, value] of Object.entries(params))
      assert.equal(url.searchParams.get(key), value);
    return response;
  };
}
function row(page, id) {
  const item = page.items.find((x) => x.id === id);
  assert.ok(item, `missing row ${id}`);
  return item;
}
function filter(page, label) {
  const choice = page.choices.find((x) => x.label === label);
  assert.ok(choice, `missing filter ${label}`);
  return choice.link;
}
async function rejected(route) {
  for (const grant of [
    undefined,
    { ...access, isManager: false },
    { ...access, projectId: other },
    { ...access, capabilities: [] },
  ]) {
    await assert.rejects(route.load(assert.fail, null, actor, grant), { status: 403 });
  }
  await assert.rejects(route.load(assert.fail, null, { ...actor, role: "employee" }, access), {
    status: 403,
  });
}
const home = () =>
  load(trainingData(project), request(`/projects/${project}/task-datasets`, groups));
const summary = (value = ready) =>
  load(
    frozenData(project, target),
    request(`${root}/${target}`, value, { include_manifest: "false" }),
  );

test("任务数据集和历史诊断严格按项目隔离，能力原因不泄露地址", async () => {
  await rejected(trainingData(project));
  const page = await home();
  clean(page);
  assert.match(JSON.stringify(row(page, "detect")), /不支持/);
  assert.deepEqual(row(page, "latest:detect").link, {
    kind: "version",
    projectId: project,
    id: target,
  });
  const diagnostics = row(page, "unrecognized").link;
  await rejected(diagnostics);
  const history = await load(
    diagnostics,
    request(
      `/projects/${project}/task-datasets/unrecognized-versions`,
      {
        ...end,
        items: [
          {
            id: other,
            name: `旧版本 ${leak}`,
            status: "failed",
            raw_task: null,
            reason: "任务缺失",
            created_at: created,
          },
        ],
        total: null,
      },
      { cursor, include_total: "false" },
    ),
    cursor,
  );
  assert.equal(history.total, null);
  assert.match(JSON.stringify(row(history, other)), /任务缺失/);
  clean(history);
  for (const change of [
    { project_id: other },
    { latest_ready_version: { ...ready, project_id: other } },
    { id: "../bad" },
  ]) {
    await assert.rejects(
      load(trainingData(project), async () => ({
        ...groups,
        items: [{ ...taskDataset, ...change }],
      })),
    );
  }
  const empty = await load(trainingData(project), async () => ({
    items: [],
    pending_membership_count: 0,
    unrecognized_version_count: 0,
  }));
  assert.equal(
    empty.items.some((item) => item.id === "unrecognized"),
    false,
  );
  const versions = await load(
    row(empty, "versions").link,
    request(root, { ...end, total: 0, items: [] }),
  );
  assert.equal(versions.total, 0);
  assert.match(versions.empty, /没有/);
});

test("版本查询跨页保留任务、状态、名称和含首尾的 UTC 日期，拒绝错误范围与游标", async () => {
  let route = row(await home(), "detect").link.search.apply(" 路口 + A ");
  const first = { ...more, total: 22, items: [ready] };
  route = filter(await load(route, request(root, first)), "已就绪");
  for (const [key, value] of [
    ["创建起始日", "2026-01-01"],
    ["创建截止日", "2026-01-02"],
  ]) {
    route = filter(await load(route, request(root, first)), `/ 输入${key}`).search.apply(value);
  }
  const page = await load(route, request(root, first, { include_total: "true", cursor: null }));
  assert.equal(page.nextCursor, cursor);
  const next = await load(
    route,
    request(
      root,
      { ...end, items: [ready] },
      {
        cursor,
        task_dataset_id: stream,
        task: "detect",
        status: "ready",
        q: "路口 + A",
        created_from: "2026-01-01",
        created_to: "2026-01-02",
        include_total: "false",
      },
    ),
    page.nextCursor,
  );
  assert.equal(next.total, null);
  assert.equal(row(next, target).values.samples, "0");
  assert.equal(row(next, target).link.kind, "version");
  clean(next);
  await rejected(route);
  await assert.rejects(load(route.search.apply("2026-02-30"), assert.fail), /有效日期/);
  await assert.rejects(load(route.search.apply("2025-12-31"), assert.fail), /不能晚于/);
  await assert.rejects(load(route, async () => first, cursor));
  await assert.rejects(
    load(route, async () => ({ ...first, items: [{ ...ready, project_id: other }] })),
    /不符/,
  );
});

test("版本详情只读一次摘要，保留构建回执，未就绪不提供洞察入口", async () => {
  assert.throws(() => frozenData(project, "../bad"));
  await rejected(frozenData(project, target));
  const requests = [];
  const page = await load(frozenData(project, target), async (...args) => {
    requests.push(args);
    return { ...ready, manifest: { bytes: "private" } };
  });
  assert.deepEqual(requests, [[`${root}/${target}?include_manifest=false`]]);
  assert.deepEqual(row(page, "parent").link, { kind: "version", projectId: project, id: baseline });
  assert.deepEqual(row(page, "job").link, { kind: "job", id: task });
  assert.deepEqual(row(page, "lineage").link, {
    kind: "lineage",
    projectId: project,
    nodeKind: "dataset",
    id: target,
  });
  assert.ok(!page.choices.some(({ link }) => link.kind === "version" && link.id === target));
  clean(page);
  const failed = await summary({
    ...ready,
    status: "failed",
    progress_pct: 0,
    error_message: `失败 token=private ${leak}`,
  });
  assert.ok(!failed.items.some((x) => x.id === "insights" || x.id === "compare"));
  assert.match(JSON.stringify(failed), /构建失败.*0%.*失败/);
  clean(failed);
  await assert.rejects(summary({ ...ready, id: other }), /不符/);
  await assert.rejects(summary({ ...ready, project_id: other }), /不符/);
});

test("不完整洞察显示真实的零、未知、历史媒体观测和分布，排除样本不当作负样本", async () => {
  const route = row(await summary(), "insights").link;
  await rejected(route);
  await assert.rejects(
    load(route, async () => ({ ...overview, version_id: baseline })),
    /不符/,
  );
  const page = await load(route, request(base, overview));
  assert.match(page.summary, /部分可用/);
  assert.match(JSON.stringify(row(page, "box_centers")), /0–1：0/);
  assert.match(JSON.stringify(row(page, "media")), /2026-01-01T00:00:00.123Z/);
  assert.match(JSON.stringify(row(page, "preparation")), /未保留/);
  clean(page);
  const excluded = {
    ...sample,
    included: false,
    exclusion_reason: "package_deduplicated",
    sha256: null,
    split: null,
    instances: null,
    class_ids: [],
    is_negative: null,
    explicit_negative: null,
  };
  const records = await load(
    row(page, "preparation").link,
    request(
      `${base}/samples`,
      { ...end, source_version_id: target, items: [excluded], total: 1 },
      { kind: "excluded" },
    ),
  );
  assert.match(row(records, task).values.status, /合并重复/);
  const detail = await load(
    row(records, task).link,
    request(`${base}/samples/${task}`, {
      ...end,
      sample: excluded,
      labels: [],
      total: null,
      source_lineage: { status: "unrecorded", reasons: ["not_in_package"], evidence: null },
    }),
  );
  assert.match(JSON.stringify(row(detail, "source")), /未进入保留训练包/);
  assert.equal(detail.total, null);
  assert.doesNotMatch(detail.summary, /明确无目标/);
});

test("冻结类别按分区和名称翻页，序号 0 与样本类型保留到下一页，拒绝外来成员", async () => {
  let route = row(await summary(), "classes").link.search.apply(" 行人+A ");
  await rejected(route);
  route = filter(
    await load(route, async () => ({ ...end, items: [cls], order_by: "index", split: null })),
    "验证集",
  );
  route = filter(
    await load(route, async () => ({ ...end, items: [cls], order_by: "index", split: "val" })),
    "实例数降序",
  );
  const distribution = await load(
    route,
    request(
      `${base}/classes`,
      { ...end, items: [cls], split: "val", order_by: "instances" },
      {
        cursor,
        order_by: "instances",
        split: "val",
        search: "行人+A",
        include_total: "false",
      },
    ),
    cursor,
  );
  clean(distribution);
  assert.equal(row(distribution, "0").values.train, 0);
  const response = { ...end, source_version_id: target, items: [sample] };
  const first = await load(row(distribution, "0").link, async () => ({ ...response, ...more }));
  const selected = filter(first, "有目标");
  await rejected(selected);
  const members = await load(
    selected,
    request(`${base}/samples`, response, {
      cursor,
      split: "val",
      class_index: "0",
      kind: "positive",
    }),
    cursor,
  );
  assert.match(JSON.stringify(row(members, task)), /明确负样本.*否/);
  await assert.rejects(
    load(selected, async () => ({ ...response, source_version_id: baseline })),
    /来源版本/,
  );
  await assert.rejects(
    load(selected, async () => ({ ...response, items: [{ ...sample, version_id: baseline }] })),
    /成员/,
  );
  await assert.rejects(
    load(selected, async () => ({ ...response, items: [{ ...sample, task_id: "../bad" }] })),
    /ID/,
  );
});

async function compareRoute() {
  const choose = row(await summary(), "compare").link;
  await rejected(choose);
  const candidates = await load(
    choose,
    request(
      root,
      {
        ...end,
        total: 3,
        items: [
          ready,
          { ...ready, id: other, contract_profile: { ...profile, bridge: "other" } },
          { ...ready, id: baseline },
        ],
      },
      { task: "detect", status: "ready" },
    ),
  );
  assert.equal(row(candidates, target).link, undefined);
  assert.equal(row(candidates, other).link, undefined);
  assert.match(row(candidates, other).values.status, /不兼容/);
  return row(candidates, baseline).link;
}

test("语义比较区分唯一内容与实际成员、未知与不变；移除项按基线类别和任务读取", async () => {
  const compare = await compareRoute();
  await rejected(compare);
  for (const mismatch of [{ version_id: other }, { baseline_id: other }, { count_unit: "tasks" }]) {
    await assert.rejects(
      load(compare, async () => ({ ...result, ...mismatch })),
      /不符/,
    );
  }
  const page = await load(compare, async (path) => {
    if (path === `${base}/compare?baseline_id=${baseline}`) return result;
    if (path === prior)
      return { ...overview, version_id: baseline, observations: { unknown_contents: 2 } };
    if (path === base) return overview;
    assert.fail(path);
  });
  assert.match(JSON.stringify(row(page, "members")), /基线图片.*2.*当前图片.*1/);
  assert.match(JSON.stringify(row(page, "validation")), /无法确认.*相同/);
  assert.match(row(page, "removed").values.summary, /1 项唯一内容.*基线/);
  assert.match(row(page, "source_unknown").values.summary, /1 项唯一内容/);
  const removed = row(page, "removed").link;
  const priorSample = { ...sample, version_id: baseline };
  const response = { ...end, source_version_id: baseline, items: [priorSample], total: 1 };
  const list = await load(
    removed,
    request(`${base}/samples`, response, { baseline_id: baseline, change: "removed" }),
  );
  const classPage = await load(
    filter(list, "选择冻结类别"),
    request(`${prior}/classes`, { ...end, items: [cls], order_by: "index", split: null }),
  );
  const filtered = await load(
    row(classPage, "0").link,
    request(`${base}/samples`, response, {
      change: "removed",
      baseline_id: baseline,
      class_index: "0",
      cursor,
    }),
    cursor,
  );
  const member = row(filtered, task).link;
  await rejected(member);
  const detail = {
    ...more,
    sample: priorSample,
    labels: [
      { class_name: "行人", class_index: 0, x_center: 0, y_center: 0.4, width: 0.3, height: 0.2 },
    ],
    total: 2,
    source_lineage: {
      kind: "accepted_reference",
      status: "partial",
      reasons: ["scan_time_unknown"],
      managed_evidence: null,
      evidence: {
        source_id: other,
        location_id: stream,
        path_digest: sha,
        scan_run_id: task,
        accepted_revision_id: null,
        revision_number: null,
        previous_revision_id: null,
        source_config_revision: 2,
        location_config_revision: 3,
        accepted_at: created,
        scan_completed_at: null,
        content_verified_at: null,
        url: leak,
      },
    },
  };
  const first = await load(
    member,
    request(`${prior}/samples/${task}`, detail, { cursor: null, include_total: "true" }),
  );
  assert.equal(first.nextCursor, cursor);
  assert.equal(first.total, 2);
  assert.match(JSON.stringify(row(first, "source")), /扫描完成时间未保留/);
  assert.match(JSON.stringify(row(first, "label:0")), /中心横坐标.*0/);
  clean(first);
  const polygon = {
    type: "polygon",
    annotation_id: other,
    annotation_version: 3,
    class_name: "行人",
    class_index: 0,
    points: [
      [0, 0],
      [1, 0],
      [0, 1],
    ],
    area: 0.5,
  };
  const second = await load(
    member,
    request(
      `${prior}/samples/${task}`,
      { ...detail, ...end, total: null, labels: [polygon] },
      { cursor, include_total: "false" },
    ),
    first.nextCursor,
  );
  assert.match(row(second, "label:0").values.summary, /3 个顶点/);
  assert.equal(second.nextCursor, null);
  await assert.rejects(
    load(member, async () => ({ ...detail, sample: { ...priorSample, task_id: other } })),
    /成员/,
  );
  await assert.rejects(
    load(member, async () => ({ ...detail, sample })),
    /成员/,
  );
  const same = row(first, target).link;
  await rejected(same);
  const matches = await load(
    same,
    request(
      `${base}/samples`,
      { ...end, source_version_id: target, items: [sample] },
      { content_sha256: sha, baseline_id: null, change: null },
    ),
  );
  assert.equal(row(matches, task).values.status, "2 个实例");
  await assert.rejects(
    load(same, async () => ({
      ...end,
      source_version_id: target,
      items: [{ ...sample, sha256: "b".repeat(64) }],
    })),
    /成员/,
  );
});

test("分割仅显示掩码元数据与托管原件证据，不读取媒体、掩码内容或清单", async () => {
  const page = await summary({
    ...ready,
    task: "segment",
    contract_profile: {
      ...profile,
      task: "segment",
      format: "aap-instance-rle",
      geometry: "instance-mask",
    },
  });
  const mask = {
    type: "instance_mask",
    class_index: 0,
    class_name: `行人 ${leak}`,
    annotation_id: other,
    annotation_version: 1,
    area: 0.2,
    area_pixels: 4,
    size: [20, 30],
    bbox_xyxy: [0, 0, 2, 2],
    pixel_sha256: sha,
    rle: { content: "private" },
  };
  const list = await load(
    row(page, "samples").link,
    request(`${base}/samples`, { ...end, source_version_id: target, items: [sample] }),
  );
  const detail = await load(
    row(list, task).link,
    request(`${base}/samples/${task}`, {
      ...end,
      sample,
      labels: [mask],
      total: 2,
      source_lineage: {
        status: "recorded",
        kind: "managed_original",
        reasons: [],
        evidence: null,
        managed_evidence: {
          owner_kind: "dataset_asset",
          content_id: task,
          location_id: other,
          size_bytes: 1024,
          sha256: sha,
          schema: 1,
          path: "internal-key",
        },
      },
    }),
  );
  assert.match(row(detail, "label:0").values.summary, /4 个前景像素/);
  assert.match(JSON.stringify(row(detail, "source")), /数据集原件.*1024/);
  clean(detail);
});
