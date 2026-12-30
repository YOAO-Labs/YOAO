import assert from "node:assert/strict";
import { test } from "node:test";
import { discussion, feedback, notifications, thread } from "../src/features/inbox.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const annotationId = "00000000-0000-4000-8000-000000000003";
const rootId = "00000000-0000-4000-8000-000000000004";
const replyId = "00000000-0000-4000-8000-000000000005";
const other = "00000000-0000-4000-8000-000000000006";
const actor = {
  id: "00000000-0000-4000-8000-000000000007",
  name: "李",
  role: "employee",
  edition: "team",
};
const access = { projectId, capabilities: ["project.read"], isManager: false, isPersonal: false };
const created = "2026-06-01T12:00:00Z";
const opaque = "opaque+/=?&甲";
const task = {
  id: taskId,
  project_id: projectId,
  display_id: "T-2",
  file_name: "测试.mov",
  file_url: "https://private.invalid",
};
const root = {
  id: rootId,
  kind: "issue",
  anchor_type: "task",
  task_id: taskId,
  project_id: projectId,
  status: "open",
  is_active: true,
  created_at: created,
  thread_parent_id: null,
  author_id: actor.id,
  author_name: actor.name,
  body: "画面中有漏标",
};
const reply = { ...root, id: replyId, kind: "comment", body: "已补充", thread_parent_id: rootId };
const notification = {
  id: other,
  type: "task.rejected",
  target_type: "task",
  target_id: taskId,
  created_at: created,
  read_at: null,
};
const noticePage = (...items) => ({
  items,
  has_more: false,
  unread: items.length,
  total: items.length,
});

function get(args, path) {
  assert.equal(args.length, 1, "GET without a body");
  const url = new URL(args[0], "https://platform.invalid");
  assert.equal(url.pathname, path);
  return url.searchParams;
}

function fact(row, label) {
  return row.facts.find((item) => item.label === label)?.value;
}

function redacted(page) {
  assert.doesNotMatch(
    JSON.stringify(page),
    /private|storageKey|Signature|https?[:%]|<\/?span|\\u001b/i,
  );
}

test("unread-only uses the server's unread count, not its unfiltered total, and never marks notices read", async () => {
  const item = {
    ...notification,
    target_type: "export",
    type: "export.ready",
    payload: {
      actor_name: "\x1b[31m<span>甲</span>",
      format: "coco",
      file_count: 0,
      download_url: "https://private.invalid/archive.zip?Signature=private",
      token: "private",
      snippet: "诊断 Authorization: Bearer private",
      error_message: "导出状态 https%3A%2F%2Fprivate.invalid\nprivate raw log",
    },
  };
  const inbox = await notifications().load(
    async (...args) => {
      const params = get(args, "/notifications");
      assert.equal(params.get("include_total"), "true");
      assert.equal(params.has("cursor"), false);
      return { items: [item], unread: 2, total: 41, next_cursor: opaque, has_more: true };
    },
    null,
    actor,
  );
  assert.equal(inbox.total, 41);
  assert.equal(inbox.nextCursor, opaque);
  assert.match(inbox.summary, /未读 2/);
  assert.deepEqual(inbox.items[0].link, { kind: "job", id: taskId });
  assert.equal(fact(inbox.items[0], "文件数"), "0");
  assert.match(fact(inbox.items[0], "摘要"), /诊断/);
  redacted(inbox);
  const unread = inbox.choices.find((choice) => choice.label.includes("未读")).link;
  const page = await unread.load(
    async (...args) => {
      const params = get(args, "/notifications");
      assert.equal(params.get("unread_only"), "true");
      assert.equal(params.get("cursor"), opaque);
      return { items: [notification], unread: 2, total: 41, has_more: false };
    },
    opaque,
    actor,
  );
  assert.equal(page.total, 2);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.items[0].link, { kind: "task", taskId });
  await assert.rejects(
    unread.load(async () => noticePage({ ...notification, read_at: created }), null, actor),
    /未读/,
  );
  await assert.rejects(
    notifications().load(async () => ({ ...noticePage(), has_more: true }), null, actor),
    /格式/,
  );
});

test("only supported notification targets can navigate; payload links and conflicting IDs never override the resource", async () => {
  const cases = [
    ["task", taskId, { project_id: projectId }, { kind: "task", taskId, projectId }],
    ["batch", taskId, { project_id: projectId }, { kind: "batch", batchId: taskId, projectId }],
    ["project", projectId, {}, { kind: "project", projectId }],
    ["async_job", other, {}, { kind: "job", id: other }],
    ["failed_prediction", other, { retry_job_id: rootId }, { kind: "job", id: rootId }],
    ["task", taskId, { task_id: other }, undefined],
    ["batch", taskId, { project_id: "../../private" }, undefined],
    [
      "feedback",
      rootId,
      { project_id: projectId, task_id: taskId, source: "annotation_comment" },
      undefined,
    ],
    [
      "bug_report",
      rootId,
      { project_id: projectId, url: "https://private.invalid", job_id: other },
      undefined,
    ],
  ];
  for (const [target_type, target_id, payload, expected] of cases) {
    const type =
      target_type === "failed_prediction"
        ? "failed_prediction.retry.started"
        : target_type === "feedback"
          ? "feedback.status_changed"
          : `${target_type}.updated`;
    const page = await notifications().load(
      async () => noticePage({ ...notification, type, target_type, target_id, payload }),
      null,
      actor,
    );
    assert.deepEqual(page.items[0].link, expected);
    redacted(page);
  }
});

test("project feedback preserves counts across server-side status and kind changes; anchors include frame and coordinate zero", async () => {
  const issue = {
    ...root,
    anchor_type: "pixel",
    annotation_id: annotationId,
    anchor_position: {
      frame: 0,
      x: 0,
      y: 0.25,
      region_bbox: [0, 0, 0.4, 0.5],
      video_context: {
        schema_version: 1,
        track_id: "track-A",
        frame_range: { from_frame: 0, to_frame: 3 },
      },
      untrusted: "private",
    },
  };
  const result = {
    items: [issue],
    next_cursor: opaque,
    total: 28,
    status_counts: { open: 22, resolved: 6, wont_fix: 0 },
  };
  const start = await feedback(projectId).load(
    async (...args) => {
      const params = get(args, "/feedbacks");
      assert.equal(params.get("project_id"), projectId);
      assert.equal(params.get("root_only"), "true");
      assert.equal(params.get("include_counts"), "true");
      assert.equal(params.has("task_id"), false);
      return result;
    },
    null,
    actor,
    access,
  );
  assert.equal(start.total, 28);
  assert.equal(start.nextCursor, opaque);
  assert.match(start.summary, /搁置 0/);
  assert.equal(fact(start.items[0], "帧索引"), "0");
  assert.equal(fact(start.items[0], "归一化坐标"), "0, 0.25");
  assert.equal(fact(start.items[0], "轨迹"), "track-A");
  redacted(start);
  const byKind = start.choices.find((choice) => choice.label.endsWith("问题")).link;
  const kindPage = await byKind.load(async () => result, null, actor, access);
  const open = kindPage.choices.find((choice) => choice.label.startsWith("未解决")).link;
  const filtered = await open.load(
    async (...args) => {
      const params = get(args, "/feedbacks");
      assert.equal(params.get("kind"), "issue");
      assert.equal(params.get("status"), "open");
      assert.equal(params.get("cursor"), opaque);
      return { ...result, next_cursor: null, total: 22 };
    },
    opaque,
    actor,
    access,
  );
  assert.equal(filtered.total, 22);
  assert.match(filtered.summary, /已解决 6/);
  for (const invalid of [{ ...root, project_id: other }, reply]) {
    await assert.rejects(
      feedback(projectId).load(async () => ({ ...result, items: [invalid] }), null, actor, access),
      /不符/,
    );
  }
  await assert.rejects(
    start.items[0].link.load(
      async () => ({ root: { ...root, task_id: other }, total: 0, items: [] }),
      null,
      actor,
      access,
    ),
    /不符/,
  );
});

test("thread totals count replies only, including replies through deleted parents, never cross-scope entries", async () => {
  const nested = { ...reply, thread_parent_id: other };
  const data = { root, items: [nested], total: 25, next_cursor: opaque };
  const route = thread(rootId, projectId);
  const page = await route.load(
    async (...args) => {
      get(args, `/feedbacks/${rootId}/thread`);
      return data;
    },
    null,
    actor,
    access,
  );
  assert.equal(page.total, 25);
  assert.match(page.counts, /本页回复 1 条.*共 25 条回复/);
  assert.equal(page.nextCursor, opaque);
  assert.deepEqual(page.items[0].link, { kind: "task", projectId, taskId });
  assert.equal(fact(page.items[1], "上级 ID"), other);
  const last = await route.load(
    async (...args) => {
      assert.equal(get(args, `/feedbacks/${rootId}/thread`).get("cursor"), opaque);
      return { ...data, items: [reply], next_cursor: null };
    },
    opaque,
    actor,
    access,
  );
  assert.equal(last.nextCursor, null);
  for (const patch of [
    { root: { ...root, id: other } },
    { root: { ...root, project_id: other } },
    { items: [{ ...reply, annotation_id: other }] },
    { items: [{ ...reply, task_id: other }] },
    { items: [root] },
  ]) {
    await assert.rejects(
      route.load(async () => ({ ...data, ...patch }), null, actor, access),
      /不符/,
    );
  }
});

test("reply notifications locate the exact descendant beyond the first page and reject stale or cyclic targets", async () => {
  const notice = {
    ...notification,
    target_type: "feedback",
    target_id: rootId,
    type: "feedback.reply_created",
    payload: { source: "feedback", project_id: projectId, task_id: taskId, reply_id: replyId },
  };
  const feed = await notifications().load(async () => noticePage(notice), null, actor);
  const route = feed.items[0].link;
  const page = await route.load(
    async (...args) => {
      const params = get(args, `/feedbacks/${rootId}/thread`);
      if (!params.has("cursor"))
        return { root, items: [{ ...reply, id: other }], total: 2, next_cursor: opaque };
      assert.equal(params.get("cursor"), opaque);
      return { root, items: [reply], total: 2, next_cursor: null };
    },
    null,
    actor,
    access,
  );
  assert.equal(fact(page.items[0], "正文"), reply.body);
  await assert.rejects(
    route.load(async () => ({ root, items: [], total: 0 }), null, actor, access),
    /不可见/,
  );
  await assert.rejects(
    route.load(
      async () => ({ root, items: [], total: 2, next_cursor: opaque }),
      null,
      actor,
      access,
    ),
    /格式|游标/,
  );
  await assert.rejects(
    route.load(
      async () => ({ root: { ...root, kind: "comment" }, items: [reply], total: 1 }),
      null,
      actor,
      access,
    ),
    /不符/,
  );
  const viewer = await notifications().load(async () => noticePage(notice), null, {
    ...actor,
    role: "viewer",
  });
  assert.equal(viewer.items[0].link, undefined);
});

const comment = {
  source: "annotation_comment",
  data: {
    id: rootId,
    project_id: null,
    annotation_id: annotationId,
    author_id: actor.id,
    author_name: actor.name,
    created_at: created,
    is_resolved: false,
    is_active: true,
    body: "<span>请检查</span> https://private.invalid/content",
    anchor: { kind: "video_frame", frameIndex: 0, trackId: "A-0" },
    attachments: [
      {
        fileName: "参考.png",
        mimeType: "image/png",
        size: 0,
        storageKey: "comment-attachments/private",
      },
    ],
    mentions: [{ displayName: "甲", userId: other }],
    canvas_drawing: { shapes: [{ type: "line", points: [0, 0] }] },
  },
};
const native = {
  source: "feedback",
  data: { ...root, kind: "comment", body: "任务留言 api_key=private" },
};

test("mixed discussion keeps both sources with the same UUID, redacts attachment paths, and separates task issues", async () => {
  const page = await discussion(taskId, projectId).load(
    async (...args) => {
      if (args[0] === `/tasks/${taskId}`) {
        get(args, args[0]);
        return task;
      }
      const params = get(args, `/tasks/${taskId}/discussion/page`);
      assert.equal(params.get("scope"), "all");
      assert.equal(params.get("cursor"), opaque);
      return { items: [comment, native], total: 23 };
    },
    opaque,
    actor,
    access,
  );
  assert.equal(page.total, 23);
  assert.notEqual(page.items[0].id, page.items[1].id);
  assert.equal(fact(page.items[0], "帧索引"), "0");
  assert.equal(fact(page.items[0], "任务编号"), task.display_id);
  assert.match(fact(page.items[0], "正文"), /请检查/);
  assert.match(fact(page.items[0], "附件 1"), /参考.png.*0 字节/);
  assert.equal(fact(page.items[0], "提及"), "甲");
  redacted(page);
  const issues = page.choices.find((choice) => choice.label.includes("未解决")).link;
  const feedback = await issues.load(
    async (...args) => {
      const params = get(args, "/feedbacks");
      assert.equal(params.get("task_id"), taskId);
      assert.equal(params.get("kind"), "issue");
      assert.equal(params.get("status"), "open");
      return { items: [], total: 0, status_counts: { open: 0, resolved: 5, wont_fix: 0 } };
    },
    null,
    actor,
    access,
  );
  assert.equal(feedback.total, 0);
  assert.match(feedback.summary, /已解决 5/);
  const counts = page.choices.find((choice) => choice.label.includes("按标注")).link;
  const counted = await counts.load(
    async (...args) => {
      if (args[0] === `/tasks/${taskId}`) return task;
      get(args, `/tasks/${taskId}/discussion/annotation-counts`);
      return { counts: { [annotationId]: 5 } };
    },
    null,
    actor,
    access,
  );
  assert.equal(counted.items[0].values.count, 5);
  await assert.rejects(
    counted.items[0].link.load(
      async (...args) => {
        if (args[0] === `/tasks/${taskId}`) return task;
        const params = get(args, `/tasks/${taskId}/discussion/page`);
        assert.equal(params.get("annotation_id"), annotationId);
        assert.equal(params.get("scope"), "annotation");
        return {
          total: 1,
          items: [{ ...comment, data: { ...comment.data, annotation_id: other } }],
        };
      },
      null,
      actor,
      access,
    ),
    /标注不符/,
  );
});

test("discussion resolves the owner before reading and rejects stale task or comment context", async () => {
  const mention = {
    ...notification,
    type: "annotation.comment_mentioned",
    target_type: "annotation_comment",
    target_id: rootId,
    payload: {
      source: "annotation_comment",
      project_id: projectId,
      task_id: taskId,
      annotation_id: annotationId,
    },
  };
  const inbox = await notifications().load(async () => noticePage(mention), null, actor);
  const route = inbox.items[0].link;
  await assert.rejects(
    route.load(
      async (...args) => {
        get(args, `/tasks/${taskId}`);
        return { ...task, project_id: other };
      },
      null,
      actor,
      access,
    ),
    /不符/,
  );
  const located = await route.load(
    async (...args) => {
      if (args[0] === `/tasks/${taskId}`) return task;
      const params = get(args, `/tasks/${taskId}/discussion/page`);
      assert.equal(params.get("annotation_id"), annotationId);
      return { total: 1, items: [comment] };
    },
    null,
    actor,
    access,
  );
  assert.equal(fact(located.items[0], "标注 ID"), annotationId);
  await assert.rejects(
    discussion(taskId).load(
      async (...args) => {
        if (args[0] === `/tasks/${taskId}`) return task;
        get(args, `/projects/${projectId}/access`);
        return { project_id: projectId, user_id: actor.id, capabilities: [] };
      },
      null,
      actor,
    ),
    /权限/,
  );
  for (const invalid of [
    { ...native, data: { ...native.data, task_id: other } },
    { ...native, data: { ...native.data, project_id: other } },
    { ...comment, data: { ...comment.data, project_id: other } },
  ]) {
    await assert.rejects(
      discussion(taskId, projectId).load(
        async (path) => (path === `/tasks/${taskId}` ? task : { items: [invalid], total: 1 }),
        null,
        actor,
        access,
      ),
      /不符|格式/,
    );
  }
  for (const denied of [
    discussion(taskId, projectId),
    feedback(projectId),
    thread(rootId, projectId),
  ]) {
    await assert.rejects(
      denied.load(assert.fail, null, { ...actor, role: "viewer" }, access),
      /无权/,
    );
    await assert.rejects(
      denied.load(assert.fail, null, actor, { ...access, projectId: other }),
      /无权/,
    );
  }
});
