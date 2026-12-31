import assert from "node:assert/strict";
import { test } from "node:test";
import { batches, batchInfo, queue } from "../src/features/queues.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const batchId = "00000000-0000-4000-8000-000000000002";
const personId = "00000000-0000-4000-8000-000000000003";
const otherId = "00000000-0000-4000-8000-000000000004";
const taskId = "00000000-0000-4000-8000-000000000005";
const cursor = "y/+&?%=甲";
const actor = { role: "employee", id: personId, edition: "team" };
const owner = { ...actor, role: "project_admin" };
const reader = { projectId, capabilities: ["project.read", "task.read"], isPersonal: false };
const annotator = { ...reader, capabilities: [...reader.capabilities, "annotation.write"] };
const reviewer = { ...reader, capabilities: [...reader.capabilities, "review.write"] };
const manager = {
  ...reader,
  isManager: true,
  capabilities: [...reader.capabilities, "project.manage"],
};
const base = `/projects/${projectId}/batches`;
const deniedRead = () => assert.fail("access must be rechecked before requesting this resource");
const reviewBatch = {
  project_id: projectId,
  project_name: "城市路口",
  batch_id: batchId,
  batch_name: "夜间",
  batch_display_id: "B-1",
  total_tasks: 16,
  review_tasks: 5,
  completed_tasks: 4,
};
const annotationBatch = {
  ...reviewBatch,
  status: "rejected",
  rejected_tasks: 2,
  in_progress_tasks: 3,
  approved_tasks: 0,
  progress_pct: 25,
  review_feedback: "注意行人 https://objects.invalid/file?signature=private",
};
const projectBatch = {
  project_id: projectId,
  id: batchId,
  name: "夜间",
  display_id: "B-1",
  status: "rejected",
  created_at: "2026-11-01",
  total_tasks: 16,
  review_tasks: 5,
  completed_tasks: 4,
  approved_tasks: 0,
  rejected_tasks: 2,
  assigned_user_ids: [personId],
  annotator_id: personId,
  annotator: { id: personId, name: "小周", email: "zhou@example.com", role: "annotator" },
  reviewer_id: otherId,
  reviewer: null,
  admin_locked: true,
  admin_lock_reason: "待复核",
  review_feedback: "重做遮挡区域",
};
const task = {
  id: taskId,
  project_id: projectId,
  batch_id: batchId,
  display_id: "T1",
  file_name: "行人.jpg",
  status: "review",
  total_predictions: 0,
  total_annotations: 2,
  file_url: "https://private.invalid/task?token=private",
};

function page(items, total = null, next_cursor = null) {
  return { items, total, has_more: next_cursor !== null, next_cursor };
}

function get(pathname, result) {
  return async (...args) => {
    assert.equal(args.length, 1, "queue and batch reads must use GET");
    const url = new URL(args[0], "https://server.invalid");
    assert.equal(url.pathname, pathname);
    return typeof result === "function" ? result(url.searchParams) : result;
  };
}

function choose(content, label) {
  const choice = content.choices.find((entry) => entry.label === label);
  assert.ok(choice, `expected filter ${label}`);
  return choice.link;
}

test("annotation filters cover later dashboard pages and preserve the exact class, task state and task cursor", async () => {
  const dashboard = get("/dashboard/annotator/batches", (params) => {
    assert.equal(params.get("include_total"), "false");
    if (params.has("cursor")) {
      assert.equal(params.get("cursor"), cursor);
      return page([annotationBatch]);
    }
    return page(
      [
        { ...annotationBatch, batch_id: otherId, in_progress_tasks: 0 },
        { ...annotationBatch, batch_name: "旧名称", in_progress_tasks: 0 },
      ],
      null,
      cursor,
    );
  });
  const searched = queue("annotate").search.apply("  b-1  ");
  const all = await searched.load(dashboard, null, actor);
  assert.equal(all.total, 2);
  const filtered = await choose(all, "标注中").load(dashboard, null, actor);
  assert.deepEqual(
    filtered.items.map(({ id }) => id),
    [batchId],
  );
  const batch = filtered.items[0];
  assert.equal(batch.values.name, "夜间");
  assert.equal(batch.values.remaining, 7);
  assert.equal(batch.facts.find((f) => f.label === "未开始").value, "2");
  assert.equal(batch.facts.find((f) => f.label === "已通过").value, "4");
  assert.doesNotMatch(JSON.stringify(batch), /private/);
  const category = "车 & 人+/?";
  const tasks = batch.link.search.apply(`  ${category}  `);
  const taskRead = get("/tasks", (params) => {
    assert.equal(params.get("project_id"), projectId);
    assert.equal(params.get("batch_id"), batchId);
    assert.equal(params.get("status"), "in_progress");
    assert.equal(params.get("class_name"), category);
    assert.equal(params.has("assignee_id"), false);
    assert.equal(params.has("unbatched"), false);
    if (params.has("cursor")) {
      assert.equal(params.get("cursor"), cursor);
      assert.equal(params.get("include_total"), "false");
      return page([]);
    }
    assert.equal(params.get("include_total"), "true");
    return page([{ ...task, status: "in_progress" }], 51, cursor);
  });
  const first = await tasks.load(taskRead, null, actor, annotator);
  assert.equal(first.total, 51);
  assert.deepEqual(first.items[0].link, { kind: "task", projectId, taskId });
  assert.doesNotMatch(JSON.stringify(first), /private/);
  const last = await tasks.load(taskRead, first.nextCursor, actor, annotator);
  assert.equal(last.total, null);
  assert.equal(last.nextCursor, null);
  const reset = await choose(first, "全部").load(
    get("/tasks", (params) => {
      assert.equal(params.has("status"), false);
      assert.equal(params.has("cursor"), false);
      assert.equal(params.get("class_name"), category);
      return page([], 0);
    }),
    null,
    actor,
    annotator,
  );
  assert.equal(reset.total, 0);
});

test("review shows all assignees in this project, including batches outside search, and never removes status=review", async () => {
  const dashboard = get("/dashboard/reviewer/batches", (params) =>
    params.has("cursor")
      ? page([
          {
            ...reviewBatch,
            batch_name: "白天",
            batch_id: otherId,
            annotator: { id: personId, name: "小周" },
          },
          {
            ...reviewBatch,
            batch_name: "雨天",
            batch_id: taskId,
            project_id: otherId,
            annotator: { id: otherId, name: "外项目" },
          },
        ])
      : page([reviewBatch], null, cursor),
  );
  const result = await queue("review").search.apply("夜间").load(dashboard, null, actor);
  assert.equal(result.total, 1);
  assert.match(result.summary, /待审 5 项/);
  const selected = result.items[0].link.search.apply("行人");
  const initial = await selected.load(
    get("/tasks", (params) => {
      assert.equal(params.get("status"), "review");
      assert.equal(params.has("assignee_id"), false);
      return page([], 0);
    }),
    null,
    actor,
    reviewer,
  );
  assert.deepEqual(
    initial.choices.map((entry) => entry.label),
    ["全部标注员", "小周"],
  );
  const assigned = choose(initial, "小周");
  const filtered = await assigned.load(
    get("/tasks", (params) => {
      assert.equal(params.get("status"), "review");
      assert.equal(params.get("assignee_id"), personId);
      assert.equal(params.get("class_name"), "行人");
      assert.equal(params.get("batch_id"), batchId);
      return page(
        [{ ...task, assignee_id: personId, reopened_count: 1, skip_reason: "请复查" }],
        1,
      );
    }),
    null,
    actor,
    reviewer,
  );
  assert.match(filtered.items[0].values.note, /跳过.*返修/);
  assert.deepEqual(filtered.items[0].link, { kind: "task", taskId, projectId });
  await assert.rejects(assigned.load(deniedRead, null, actor, annotator), /权限/);
  await assert.rejects(
    selected.load(get("/tasks", page([{ ...task, batch_id: otherId }])), null, actor, reviewer),
    /不符/,
  );
});

test("personal edition allows annotation only; viewer, lost capability and stale project access cannot open nested rows", async () => {
  const personal = { ...actor, edition: "personal" };
  await assert.rejects(queue("review").load(deniedRead, null, personal), /个人版/);
  for (const mode of ["annotate", "review"]) {
    await assert.rejects(queue(mode).load(deniedRead, null, { ...actor, role: "viewer" }), /权限/);
  }
  const result = await queue("annotate").load(
    get("/dashboard/annotator/batches", page([annotationBatch])),
    null,
    personal,
  );
  const selected = result.items[0].link;
  for (const access of [
    reader,
    { ...annotator, projectId: otherId },
    { ...annotator, capabilities: ["annotation.write"] },
  ]) {
    await assert.rejects(selected.load(deniedRead, null, actor, access), /权限/);
  }
  await assert.rejects(batches(projectId).load(deniedRead, null, actor, annotator), /权限/);
  await assert.rejects(batchInfo(projectId, batchId).load(deniedRead, null, actor, reader), /权限/);
});

test("inconsistent cursors and cyclic dashboard pages cannot turn partial data into a complete result", async () => {
  const list = queue("annotate");
  await assert.rejects(
    list.load(
      get("/dashboard/annotator/batches", { ...page([annotationBatch]), has_more: true }),
      null,
      actor,
    ),
    /格式/,
  );
  let i = 0;
  await assert.rejects(
    list.load(
      get("/dashboard/annotator/batches", () => page([], null, [cursor, "next", cursor][i++])),
      null,
      actor,
    ),
    /游标/,
  );
});

test("project batch filters exclude unclassified tasks from batch counts and drill into the authorized unbatched relation", async () => {
  const read = async (path) => {
    if (path === base)
      return [projectBatch, { ...projectBatch, id: otherId, name: "白天", status: "active" }];
    assert.equal(path, `${base}/unclassified-count`);
    return { count: 7 };
  };
  const list = batches(projectId);
  const content = await list.load(read, null, owner, manager);
  assert.match(content.summary, /共 2 批.*未归类 7/);
  assert.equal(content.choices.find((choice) => choice.label === "已退回").hint, "1 批");
  const unclassified = content.items.find((row) => row.id === "unbatched").link;
  const tasks = await unclassified.load(
    get("/tasks", (params) => {
      assert.equal(params.get("project_id"), projectId);
      assert.equal(params.get("unbatched"), "true");
      assert.equal(params.has("batch_id"), false);
      return page([{ ...task, batch_id: null }], 1);
    }),
    null,
    owner,
    manager,
  );
  assert.equal(tasks.total, 1);
  await assert.rejects(unclassified.load(deniedRead, null, actor, annotator), /权限/);
  const selected = await choose(content, "已退回")
    .search.apply(" 夜间 ")
    .load(read, null, owner, manager);
  assert.deepEqual(
    selected.items.map((row) => row.link),
    [{ kind: "batch", projectId, batchId }],
  );
  assert.equal(selected.total, 1);
});

test("batch detail keeps lock, review reasons and unresolvable member IDs; nested history is manager and team only", async () => {
  const route = batchInfo(projectId, batchId);
  const read = get(`${base}/${batchId}`, projectBatch);
  const data = await route.load(read, null, owner, manager);
  const field = (label, group) =>
    data.items.find(({ values }) => values.label === label && values.group === group).values.value;
  assert.equal(field("锁定原因", "管理锁"), "待复核");
  assert.equal(field("审核反馈", "审核"), "重做遮挡区域");
  assert.equal(field("姓名", "标注员"), "小周");
  assert.equal(field("用户ID", "审核员"), otherId);
  assert.equal(field("已通过", "整批任务"), "0");
  const history = data.items.find(({ values }) => values.label === "操作历史").link;
  for (const [user, access] of [
    [actor, annotator],
    [
      { ...owner, edition: "personal" },
      { ...manager, isPersonal: true },
    ],
  ]) {
    const detail = await route.load(read, null, user, access);
    assert.ok(!detail.items.some(({ values }) => values.label === "操作历史"));
    await assert.rejects(history.load(deniedRead, null, user, access), /权限/);
  }
  const tasks = data.items.find(({ values }) => values.label === "任务列表").link;
  await tasks.load(
    get("/tasks", (params) => {
      assert.equal(params.get("batch_id"), batchId);
      assert.equal(params.has("unbatched"), false);
      return page([], 0);
    }),
    null,
    owner,
    manager,
  );
  for (const mismatch of [{ project_id: otherId }, { id: otherId }, { annotator_id: otherId }]) {
    await assert.rejects(
      route.load(get(`${base}/${batchId}`, { ...projectBatch, ...mismatch }), null, owner, manager),
      /不符|格式/,
    );
  }
});

test("history projects the selected batch's bulk outcome, assignment and reset counts without raw nested data", async () => {
  const data = await batchInfo(projectId, batchId).load(
    get(`${base}/${batchId}`, projectBatch),
    null,
    owner,
    manager,
  );
  const history = data.items.find(({ values }) => values.label === "操作历史").link;
  const event = {
    id: 20,
    target_type: "batch",
    target_id: batchId,
    actor_email: "owner@example.com",
    created_at: "2026-12-01",
  };
  const path = `${base}/${batchId}/audit-logs`;
  const result = await history.load(
    get(
      path,
      page(
        [
          {
            ...event,
            action: "batch.bulk_archive",
            target_type: "project",
            target_id: projectId,
            detail: {
              batch_ids: [batchId, otherId],
              succeeded: [],
              failed: [{ batch_id: otherId, reason: "other-private" }],
              skipped: [{ batch_id: batchId, reason: "已锁定" }],
            },
          },
          {
            ...event,
            id: 19,
            action: "batch.reset_to_draft",
            detail: {
              cascade: { predictions: 0, prediction_jobs: 3, debug: "private" },
              reason: "修正流程",
            },
          },
          {
            ...event,
            id: 18,
            action: "batch.assignment_apply",
            detail: {
              assignment: { batch_id: batchId, after_reviewer_id: personId, token: "private" },
            },
          },
          {
            ...event,
            id: 17,
            action: "batch.status_changed",
            detail: { before: "approved", after: "reviewing", reverse: true, reason: "复检" },
          },
        ],
        54,
        cursor,
      ),
    ),
    null,
    owner,
    manager,
  );
  assert.equal(result.total, 54);
  assert.equal(result.items[0].values.change, "跳过");
  assert.equal(result.items[0].values.reason, "已锁定");
  assert.equal(result.items[1].facts.find((f) => f.label === "预测").value, "0");
  assert.equal(result.items[2].facts.find((f) => f.label === "新审核员").value, personId);
  assert.match(result.items[3].values.change, /已通过.*审核中.*逆向/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const last = await history.load(
    get(path, (params) => {
      assert.equal(params.get("cursor"), cursor);
      assert.equal(params.get("include_total"), "false");
      return page([]);
    }),
    result.nextCursor,
    owner,
    manager,
  );
  assert.equal(last.total, null);
  await assert.rejects(
    history.load(
      get(
        path,
        page([
          {
            ...event,
            action: "batch.assignment_apply",
            detail: { assignment: { batch_id: otherId } },
          },
        ]),
      ),
      null,
      owner,
      manager,
    ),
    /格式/,
  );
});
