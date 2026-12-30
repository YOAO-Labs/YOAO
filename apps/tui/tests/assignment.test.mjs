import assert from "node:assert/strict";
import { test } from "node:test";
import { assignmentMenu, canAssign } from "../src/features/assignment.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const projectId = uuid(1);
const project = `/projects/${projectId}`;
const assignment = `${project}/data-manager/tasks/assignment`;
const version = "a0".repeat(32);
const first = uuid(10);
const batch = uuid(20);
const access = {
  isManager: true,
  isPersonal: false,
  projectId,
  capabilities: ["project.read", "member.read", "project.manage"],
};
function selection(ids = [first]) {
  return { ids, project: { id: projectId }, access: { ...access } };
}
function employee(n, role, name) {
  return {
    id: uuid(2000 + n),
    user_id: uuid(n),
    user_name: name,
    user_email: `user${n}@example.test`,
    platform_role: "employee",
    role,
    assigned_at: "2026-01-01T00:00:00Z",
    avatar_ref: "https://cdn.test/user?signature=private",
  };
}
const annotator = employee(30, "annotator", "小杨");
const reviewer = employee(31, "reviewer", "小王");
const inherited = employee(32, "reviewer", "小叶");
const roster = [annotator, reviewer, inherited];
function option(menu, label) {
  const item = menu.items.find((candidate) => label.test(candidate.label));
  assert.ok(item, `No option ${label} in ${menu.title}`);
  return item;
}
async function choose(menu, role, value) {
  const candidates = await option(menu, role).select();
  return option(candidates, value).select();
}
async function assign(scope = selection()) {
  const menu = await assignmentMenu(async (...args) => {
    assert.deepEqual(args, [`${project}/members`]);
    return roster;
  }, scope);
  return choose(menu, /^标注员/, /小杨/);
}
function task(id, fields = {}) {
  return {
    task_id: id,
    task_display_id: `T-${id.slice(-4)}`,
    status: "review",
    batch_id: batch,
    before_annotator_id: null,
    after_annotator_id: annotator.user_id,
    effective_before_annotator_id: null,
    effective_after_annotator_id: annotator.user_id,
    before_reviewer_id: reviewer.user_id,
    after_reviewer_id: reviewer.user_id,
    effective_before_reviewer_id: reviewer.user_id,
    effective_after_reviewer_id: reviewer.user_id,
    will_change: true,
    reason: null,
    ...fields,
  };
}
function response(items = [task(first)], fields = {}) {
  return {
    task_ids: items.map(({ task_id }) => task_id).sort(),
    preview_version: version,
    items,
    eligible_count: items.length,
    failed_count: 0,
    skipped_count: 0,
    succeeded: [],
    ...fields,
  };
}

test("only team managers with the current project's management grant may read assignment candidates", async () => {
  assert.equal(canAssign(access), true);
  for (const patch of [
    { isManager: false },
    { isPersonal: true },
    { capabilities: ["project.read", "member.manage", "annotation.write"] },
  ]) {
    const scope = selection();
    Object.assign(scope.access, patch);
    assert.equal(canAssign(scope.access), false);
    await assert.rejects(assignmentMenu(assert.fail, scope), /权限/);
  }
  const other = selection();
  other.access.projectId = uuid(2);
  await assert.rejects(assignmentMenu(assert.fail, other), /失效/);
  for (const invalid of [
    { items: roster },
    [annotator, annotator],
    [{ ...annotator, user_id: null }],
  ]) {
    await assert.rejects(
      assignmentMenu(async () => invalid, selection()),
      /成员/,
    );
  }
});

test("local paging and search over the unpaginated project roster never offer the wrong role or platform account", async () => {
  const many = Array.from({ length: 43 }, (_, i) => employee(100 + i, "annotator", `成员${i}`));
  const menu = await assignmentMenu(async (...args) => {
    assert.deepEqual(args, [`${project}/members`]);
    return [
      reviewer,
      employee(36, "viewer", "访客"),
      { ...employee(37, "annotator", "管理员"), platform_role: "project_admin" },
      ...many,
    ];
  }, selection());
  const reviewers = await option(menu, /^审核员/).select();
  assert.ok(option(reviewers, /小王/));
  assert.ok(!reviewers.items.some((row) => /访客|管理员|成员\d/.test(row.label)));
  const page = await option(menu, /^标注员/).select();
  assert.ok(!page.items.some((row) => /小王|访客|管理员|成员42/.test(row.label)));
  const seen = [];
  let current = page;
  for (;;) {
    const visible = current.items.filter((row) => row.label.startsWith("成员"));
    assert.ok(visible.length <= 20);
    seen.push(...visible.map((row) => row.hint));
    const more = current.items.find((row) => row.label === "下一页");
    if (!more) break;
    current = await more.select();
  }
  assert.equal(seen.length, many.length);
  many.forEach((member, i) => assert.ok(seen[i].includes(member.user_id)));
  assert.ok(option(await option(current, /上一页/).select(), /成员20/));
  const filter = await option(current, /筛选/).select();
  const filtered = await filter.submit("  USER142@EXAMPLE.TEST  ");
  assert.ok(!filtered.items.some((row) => /上一页|下一页/.test(row.label)));
  const edited = await option(filtered, /成员42/).select();
  assert.match(option(edited, /^标注员/).label, /成员42/);
  assert.ok(!menu.items.some((row) => row.label.includes("预览")));
  const reverted = await choose(edited, /^标注员/, /保持不变/);
  assert.ok(!reverted.items.some((row) => row.label.includes("预览")));
});

test("clear is explicit null, keep is absent; review falls back to the batch member rather than becoming unassigned", async () => {
  const initial = await choose(await assign(), /^审核员/, /清除/);
  const menu = await choose(initial, /^标注员/, /保持不变/);
  const item = task(first, {
    after_annotator_id: null,
    effective_after_annotator_id: null,
    after_reviewer_id: null,
    effective_after_reviewer_id: inherited.user_id,
  });
  const expected = { task_ids: [first], reviewer_id: null };
  const ready = await option(menu, /预览/).select(async (...args) => {
    assert.deepEqual(args, [`${assignment}-preview`, expected]);
    return response([item]);
  });
  assert.equal(ready.kind, "assignment");
  const row = ready.sheet.items[0];
  assert.match(row.values.reviewer, /小王.*小叶/);
  assert.match(row.values.task_reviewer, /小王.*无指定/);
  const facts = row.facts.map(({ value }) => value).join("\n");
  for (const id of [first, batch, reviewer.user_id, inherited.user_id])
    assert.ok(facts.includes(id));
  assert.doesNotMatch(JSON.stringify(ready.sheet), /signature=|https:|private/);
  const receipt = await ready.apply(async (...args) => {
    assert.deepEqual(args, [`${assignment}-apply`, { ...expected, preview_version: version }, 200]);
    return response([item], { succeeded: [first] });
  });
  assert.deepEqual(receipt.succeeded, [first]);
  assert.equal(receipt.items[0].values.status, "成功");
});

test("the receipt follows per-task results, including a newly locked task and a new override with unchanged effective member", async () => {
  const ids = [first, uuid(11), uuid(12), uuid(13)];
  const menu = await assign(selection(ids));
  const changed = task(first, { effective_before_annotator_id: annotator.user_id });
  const skipped = task(ids[2], {
    before_annotator_id: annotator.user_id,
    effective_before_annotator_id: annotator.user_id,
    will_change: false,
    reason: "assignment_unchanged",
  });
  const missing = {
    task_id: ids[3],
    will_change: false,
    reason: "task_not_found_or_outside_project",
  };
  const expected = { task_ids: ids, annotator_id: annotator.user_id };
  const ready = await option(menu, /预览/).select(async (...args) => {
    assert.deepEqual(args, [`${assignment}-preview`, expected]);
    return response([changed, task(ids[1]), skipped, missing], {
      eligible_count: 2,
      skipped_count: 1,
      failed_count: 1,
    });
  });
  assert.equal(ready.blocked, undefined);
  const [override, , same, outside] = ready.sheet.items;
  assert.match(override.values.task_annotator, /无指定.*小杨/);
  assert.equal(override.values.annotator, "小杨");
  assert.ok(override.facts.some((fact) => fact.value.includes(annotator.user_id)));
  assert.equal(same.values.status, "跳过");
  assert.match(outside.values.reason, /项目/);
  const receipt = await ready.apply(async (...args) => {
    assert.deepEqual(args, [`${assignment}-apply`, { ...expected, preview_version: version }, 200]);
    const locked = task(ids[1], { will_change: false, reason: "task_locked" });
    return response([changed, locked, skipped, missing], {
      succeeded: [first],
      eligible_count: 1,
      skipped_count: 1,
      failed_count: 2,
    });
  });
  assert.deepEqual(receipt.succeeded, [first]);
  assert.deepEqual(
    receipt.items.map((item) => item.values.status),
    ["成功", "失败", "跳过", "失败"],
  );
  assert.match(receipt.summary, /成功 1.*跳过 1.*失败 2/);
  assert.match(receipt.items[1].values.reason, /编辑/);
  assert.doesNotMatch(receipt.items[1].values.annotator, /小杨/);
});

test("a preview with no eligible changes remains inspectable but cannot be applied", async () => {
  const menu = await choose(await assign(), /^审核员/, /小叶/);
  const ready = await option(menu, /预览/).select(async (path, payload) => {
    assert.equal(path, `${assignment}-preview`);
    assert.deepEqual(payload, {
      task_ids: [first],
      annotator_id: annotator.user_id,
      reviewer_id: inherited.user_id,
    });
    const rejected = task(first, {
      after_reviewer_id: inherited.user_id,
      effective_after_reviewer_id: inherited.user_id,
      will_change: false,
      status: "pending",
      reason: "reviewer_assignment_requires_review",
    });
    return response([rejected], { eligible_count: 0, failed_count: 1 });
  });
  assert.match(ready.sheet.items[0].values.reason, /待审核/);
  assert.ok(ready.blocked);
  await assert.rejects(ready.apply(assert.fail), /没有可分派/);
});

test("changing people, project, selected tasks or permission invalidates an old preview, including one still loading", async () => {
  const menu = await assign();
  const preview = option(menu, /预览/);
  const ready = await preview.select(async () => response());
  await choose(menu, /^标注员/, /清除/);
  await assert.rejects(ready.apply(assert.fail), /失效/);
  const pending = Promise.withResolvers();
  const loading = preview.select(() => pending.promise);
  await choose(menu, /^审核员/, /小叶/);
  pending.resolve(response());
  await assert.rejects(loading, /失效/);
  for (const change of [
    (s) => s.ids.push(uuid(11)),
    (s) => {
      s.project.id = uuid(3);
    },
    (s) => {
      s.access.isManager = false;
    },
  ]) {
    const scope = selection();
    const plan = await option(await assign(scope), /预览/).select(async () => response());
    change(scope);
    await assert.rejects(plan.apply(assert.fail), /失效|权限/);
  }
});

test("a conflict, revoked permission or lost reply consumes the preview before sending; there is no replay", async () => {
  for (const failure of [
    new HttpFailure(409, "stale"),
    new HttpFailure(403, "forbidden"),
    new Error("disconnected"),
  ]) {
    const menu = await assign();
    const plan = await option(menu, /预览/).select(async () => response());
    const pending = Promise.withResolvers();
    const applying = plan.apply(() => pending.promise);
    await assert.rejects(plan.apply(assert.fail), /失效/);
    pending.reject(failure);
    await assert.rejects(applying, (error) => error === failure);
    await assert.rejects(plan.apply(assert.fail), /失效/);
  }
});

test("reject mismatched, partial or contradictory server responses instead of labelling a 200 as success", async () => {
  const preview = option(await assign(), /预览/);
  for (const invalid of [
    response([], { task_ids: [first] }),
    response([task(uuid(12))]),
    response([task(first), task(first)], { task_ids: [first] }),
    response([task(first, { after_annotator_id: null })]),
    response([task(first, { effective_after_reviewer_id: undefined })]),
    response(undefined, { eligible_count: 0 }),
    response(undefined, { preview_version: "short" }),
    response(undefined, { succeeded: [first] }),
  ]) {
    await assert.rejects(
      preview.select(async () => invalid),
      /分派结果/,
    );
  }
  for (const patch of [
    { succeeded: [uuid(12)] },
    { succeeded: [first, first] },
    { succeeded: [] },
    { succeeded: undefined },
    { preview_version: "b".repeat(64) },
    { task_ids: [first, uuid(11)] },
  ]) {
    const ready = await preview.select(async () => response());
    await assert.rejects(
      ready.apply(async () => response(undefined, { succeeded: [first], ...patch })),
      /分派结果/,
    );
  }
});
