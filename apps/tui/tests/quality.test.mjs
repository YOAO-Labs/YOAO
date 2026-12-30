import assert from "node:assert/strict";
import { test } from "node:test";
import { quality } from "../src/features/quality.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const owner = { role: "project_admin", id: id(1), edition: "team" };
const dataset = { id: id(2), created_by: owner.id, archived_at: null, data_type: "image" };
const now = "2026-12-04T10:00:00Z";
const cursor = "下一页+/=&?#";
const digest = "abcd".repeat(16);
const hidden = "https://private.invalid/object?signature=should-not-appear";
const run = {
  id: id(3),
  dataset_id: dataset.id,
  async_job_id: id(4),
  rule_version: "image-v1",
  config: { min_width: 50, max_width: 100, min_height: 40, max_height: 150 },
  status: "failed",
  total: 32,
  processed: 28,
  summary: {
    checked_count: 28,
    skipped_count: 0,
    issue_count: 2,
    duplicate_group_count: 1,
    duplicate_member_count: 2,
    debug: hidden,
  },
  error_code: "worker_failed",
  created_at: now,
  completed_at: now,
};
const evidence = {
  item_id: id(5),
  asset_id: id(6),
  file_name: "侧面.jpg",
  sha256: digest,
  size_bytes: 2048,
  state: "checked",
  reason_code: null,
  bytes_verified: true,
  findings: ["dimensions_out_of_range"],
  width: 180,
  height: 100,
  observed_at: now,
  duplicate_count: 2,
  review_revision: 0,
};
const result = {
  ...evidence,
  id: id(7),
  run_id: run.id,
  stale: true,
  review_state: "confirmed",
  review_revision: 1,
  review_note: `确认异常 ${hidden}`,
  reviewed_by: owner.id,
  reviewed_at: now,
};
const batch = {
  id: id(8),
  quality_run_id: run.id,
  async_job_id: id(9),
  created_by: owner.id,
  selection: {
    scope: "filtered",
    query: { review: "open", finding: "exact_duplicate", sha256: digest },
    debug: hidden,
  },
  proof: { rule_version: run.rule_version, config: run.config, internal: "should-not-appear" },
  scope_digest: "9".repeat(64),
  decision: "dismissed",
  note: "保留重复样本 token=should-not-appear",
  status: "partial",
  total: 2,
  actionable_count: 2,
  historical_count: 1,
  processed: 2,
  summary: {
    applied_count: 1,
    conflict_count: 1,
    blocked_count: 0,
    processed_count: 2,
    partial: true,
  },
  error_code: null,
  created_at: now,
  expires_at: "2026-12-04T10:10:00Z",
  completed_at: now,
};
const member = {
  id: id(10),
  result_id: result.id,
  snapshot: { ...evidence, source_id: null, historical: true, secret: "should-not-appear" },
  state: "conflict",
  reason_code: "evidence_or_review_changed",
  applied_revision: null,
  processed_at: now,
};
const root = `/datasets/${dataset.id}`;
const runs = `${root}/quality-runs`;
const selected = `${runs}/${run.id}`;
const results = `${selected}/results`;
const history = `${selected}/review-batches`;
const detail = `${history}/${batch.id}`;
const members = `${detail}/members`;
const qualityRoute = quality(dataset.id);

function page(items, total = null, next_cursor = null) {
  return { items, has_more: next_cursor !== null, total, next_cursor };
}

function load(route, path, response, after = null, filters = {}, actor = owner) {
  const read = async (...args) => {
    assert.equal(args.length, 1, "quality reads never send a request body");
    const url = new URL(args[0], "https://server.invalid");
    if (url.pathname === root) return dataset;
    assert.equal(url.pathname, path);
    const query = [selected, detail].includes(path)
      ? {}
      : {
          limit: "20",
          include_total: "true",
          ...(after ? { cursor: after } : {}),
          ...filters,
        };
    assert.deepEqual(Object.fromEntries(url.searchParams), query);
    return response;
  };
  return route.load(read, after, actor);
}

function value(row, label) {
  const fact = row.facts.find((item) => item.label === label);
  assert.ok(fact, `missing ${label}`);
  return fact.value;
}

function open(content, label) {
  const row = content.items.find((item) => item.values.label === label && item.link);
  assert.ok(row, `missing ${label}`);
  return row.link;
}

function choose(content, label) {
  const option = content.choices.find((choice) => choice.label === label);
  assert.ok(option, `missing ${label}`);
  return option.link;
}

async function runRoute() {
  const list = await load(qualityRoute, runs, page([run], 1));
  return list.items[0].link;
}

async function runReport() {
  return load(await runRoute(), selected, run);
}

async function batchRoute() {
  const list = await load(open(await runReport(), "批量复核历史"), history, page([batch], 1));
  return list.items[0].link;
}

test("run history keeps server totals; the fresh report has rules, progress, failure reason and actual job", async () => {
  const admin = { ...owner, id: id(12), role: "super_admin" };
  const list = await load(qualityRoute, runs, page([run], 27, cursor), null, {}, admin);
  assert.equal(list.total, 27);
  assert.equal(list.nextCursor, cursor);
  const [row] = list.items;
  assert.equal(row.values.progress, "28 / 32");
  assert.match(value(row, "原因"), /执行中断.*worker_failed/);
  assert.equal(value(row, "未检测"), "0");
  assert.equal(value(row, "重复成员"), "2");
  assert.equal(value(row, "宽度"), "50–100 px");
  assert.equal(value(row, "高度"), "40–150 px");
  const later = await load(qualityRoute, runs, page([]), list.nextCursor);
  assert.equal(later.total, null);
  const fresh = await load(row.link, selected, {
    ...run,
    status: "completed",
    error_code: null,
    processed: 32,
  });
  assert.match(fresh.summary, /已完成.*32 \/ 32/);
  assert.deepEqual(open(fresh, "异步作业详情"), { kind: "job", id: run.async_job_id });
  assert.doesNotMatch(JSON.stringify([list, fresh]), /private.invalid|should-not-appear/);
});

test("intersect findings, review and verified duplicate group on the server, then reset individual filters", async () => {
  const all = open(await runReport(), "检测结果");
  const first = await load(all, results, page([result], 25, cursor));
  const row = first.items[0];
  assert.deepEqual(row.link, { kind: "sample", datasetId: dataset.id, itemId: result.item_id });
  assert.match(row.values.result, /尺寸超出范围.*精确重复 2 项/);
  assert.match(value(row, "历史证据"), /已变化或删除/);
  assert.match(value(row, "复核备注"), /确认异常/);
  assert.doesNotMatch(JSON.stringify(first), /private.invalid|should-not-appear/);
  const byFinding = await load(choose(first, "精确重复"), results, page([result]), null, {
    finding: "exact_duplicate",
  });
  const both = { finding: "exact_duplicate", review: "confirmed" };
  const filtered = await load(choose(byFinding, "已确认"), results, page([result]), null, both);
  const group = filtered.choices.find((choice) => choice.label.startsWith("重复组 ")).link;
  const scope = { ...both, sha256: digest };
  const grouped = await load(group, results, page([result], 2, cursor), null, scope);
  assert.equal(grouped.total, 2);
  assert.equal(group.search.value, digest);
  await load(group, results, page([result]), grouped.nextCursor, scope);
  await load(choose(grouped, "清除 SHA-256 筛选"), results, page([]), null, both);
  await load(choose(grouped, "全部复核状态"), results, page([]), null, {
    finding: both.finding,
    sha256: digest,
  });
  const empty = await load(choose(grouped, "清空全部筛选"), results, page([], 0));
  assert.equal(empty.total, 0);
  await load(all.search.apply(` ${digest.toUpperCase()} `), results, page([result]), null, {
    sha256: digest,
  });
  assert.throws(() => all.search.apply("../bad?token=hidden"), /SHA-256/);
  await assert.rejects(
    load(group, results, page([{ ...result, sha256: "f".repeat(64) }]), null, scope),
    /筛选条件不符/,
  );
});

test("unverified skipped results and pending rows do not imply a pass or a duplicate group", async () => {
  const route = open(await runReport(), "检测结果");
  const skipped = {
    ...result,
    state: "skipped",
    sha256: null,
    bytes_verified: false,
    width: null,
    height: null,
    size_bytes: 0,
    reason_code: "content_unverified",
    findings: [],
    duplicate_count: 0,
    stale: false,
    review_state: "open",
    review_note: "",
    review_revision: 0,
    reviewed_at: null,
    reviewed_by: null,
  };
  const pending = {
    ...skipped,
    state: "pending",
    id: id(15),
    reason_code: null,
    observed_at: null,
  };
  const list = await load(route, results, page([skipped, pending]));
  const [row, waiting] = list.items;
  assert.match(row.values.result, /未检测.*尚无可信内容身份/);
  assert.equal(value(row, "本轮完整字节核验"), "否");
  assert.equal(value(row, "大小（字节）"), "0");
  assert.equal(value(row, "宽度（px）"), "—");
  assert.equal(waiting.values.result, "等待检测");
  assert.ok(!list.choices.some((option) => option.label.startsWith("重复组 ")));
  await load(choose(list, "未检测"), results, page([skipped]), null, { finding: "skipped" });
});

test("review history separates fixed scope and current sample; conflict keeps revision zero and no applied revision", async () => {
  const route = open(await runReport(), "批量复核历史");
  const list = await load(route, history, page([batch], 30), cursor);
  const [row] = list.items;
  assert.equal(value(row, "冲突"), "1");
  assert.equal(value(row, "阻止"), "0");
  assert.equal(value(row, "部分完成"), "是");
  assert.equal(value(row, "复核筛选"), "待复核");
  assert.equal(value(row, "复核决定"), "已忽略");
  assert.match(value(row, "复核备注"), /保留重复样本/);
  const report = await load(row.link, detail, batch);
  assert.deepEqual(open(report, "异步作业详情"), { kind: "job", id: batch.async_job_id });
  const fixed = open(report, "固定成员");
  const first = await load(fixed, members, page([member], 2, cursor));
  const [conflict] = first.items;
  assert.equal(conflict.values.revision, "0 → —");
  assert.equal(conflict.values.evidence, "历史证据");
  assert.match(value(conflict, "原因"), /证据或复核修订已变化/);
  assert.deepEqual(conflict.link, {
    kind: "sample",
    datasetId: dataset.id,
    itemId: evidence.item_id,
  });
  const applied = {
    ...member,
    id: id(11),
    state: "applied",
    reason_code: null,
    applied_revision: 1,
  };
  const last = await load(fixed, members, page([applied]), first.nextCursor);
  assert.equal(last.items[0].values.revision, "0 → 1");
  assert.doesNotMatch(JSON.stringify([list, report, first]), /should-not-appear|9999999999999999/);
  const preview = await load(row.link, detail, { ...batch, status: "preview", async_job_id: null });
  assert.match(preview.summary, /尚未执行/);
  assert.ok(!preview.items.some((item) => item.link?.kind === "job"));
});

test("all nested routes recheck management and archive status before reading evidence", async () => {
  const runPage = await runReport();
  const batchPage = await load(await batchRoute(), detail, batch);
  const routes = [
    qualityRoute,
    await runRoute(),
    open(runPage, "检测结果"),
    open(runPage, "批量复核历史"),
    await batchRoute(),
    open(batchPage, "固定成员"),
  ];
  for (const route of routes) {
    await assert.rejects(
      route.load(() => assert.fail("non-admin"), null, { ...owner, role: "employee" }),
      { status: 403 },
    );
    for (const change of [{ created_by: id(12) }, { archived_at: now }]) {
      await assert.rejects(
        route.load(
          async (path) => {
            assert.equal(path, root);
            return { ...dataset, ...change };
          },
          cursor,
          owner,
        ),
        { status: 403 },
      );
    }
  }
});

test("reject mismatched resources, invalid links, counts and cursors instead of rendering misleading data", async () => {
  await assert.rejects(
    quality("../dataset").load(() => assert.fail("invalid dataset"), null, owner),
    /ID 无效/,
  );
  await assert.rejects(
    load(qualityRoute, runs, page([{ ...run, dataset_id: id(12) }])),
    /数据集不符/,
  );
  await assert.rejects(load(await runRoute(), selected, { ...run, id: id(12) }), /轮次与请求不符/);
  await assert.rejects(load(qualityRoute, runs, page([{ ...run, processed: -1 }])), /格式不正确/);
  await assert.rejects(load(qualityRoute, runs, page([run], 12, cursor), cursor), /格式不正确/);
  const runPage = await runReport();
  const rows = open(runPage, "检测结果");
  await assert.rejects(load(rows, results, page([{ ...result, run_id: id(12) }])), /轮次不符/);
  await assert.rejects(load(rows, results, page([{ ...result, item_id: "../sample" }])), /ID 无效/);
  await assert.rejects(load(rows, results, page([{ ...result, stale: "false" }])), /格式不正确/);
  await assert.rejects(
    load(open(runPage, "批量复核历史"), history, page([{ ...batch, quality_run_id: id(12) }])),
    /轮次不符/,
  );
  const route = await batchRoute();
  await assert.rejects(load(route, detail, { ...batch, id: id(12) }), /批次与请求不符/);
  await assert.rejects(load(route, detail, { ...batch, async_job_id: "not-a-job" }), /ID 无效/);
  const fixed = open(await load(route, detail, batch), "固定成员");
  await assert.rejects(
    load(
      fixed,
      members,
      page([{ ...member, snapshot: { ...member.snapshot, item_id: "../item" } }]),
    ),
    /ID 无效/,
  );
});
