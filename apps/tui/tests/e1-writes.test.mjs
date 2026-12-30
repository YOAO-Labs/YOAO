import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { Client } from "../src/client.ts";
import {
  copyToPrivateViewReview,
  deletePrivateViewReview,
  renamePrivateViewReview,
  updatePrivateViewReview,
  validateViewName,
} from "../src/features/views.ts";
import { markAllReadReview } from "../src/features/inbox.ts";
import { notificationSettings } from "../src/features/settings.ts";
import { Profiles } from "../src/runtime/profiles.ts";
import { Session } from "../src/runtime/session.ts";
import { pageActions } from "../src/ui/actions.ts";

const projectId = "10000000-0000-4000-8000-000000000001";
const actor = {
  id: "20000000-0000-4000-8000-000000000002",
  name: "标注员甲",
  role: "employee",
  edition: "team",
};
const otherUserId = "20000000-0000-4000-8000-000000000099";
const ownViewId = "30000000-0000-4000-8000-000000000011";
const sharedViewId = "30000000-0000-4000-8000-000000000012";
const createdViewId = "30000000-0000-4000-8000-000000000013";
const copiedViewId = "30000000-0000-4000-8000-000000000014";
const noticeUnreadId = "40000000-0000-4000-8000-000000000021";
const noticeReadId = "40000000-0000-4000-8000-000000000022";
const taskId = "50000000-0000-4000-8000-000000000031";

const projectRow = {
  id: projectId,
  name: "质检项目",
  type_key: "image_detection",
  data_type: "image",
  status: "in_progress",
  total_tasks: 1,
  completed_tasks: 0,
  review_tasks: 0,
  in_progress_tasks: 1,
  ai_completed_tasks: 0,
};

const schema = {
  project_kind: { data_type: "image", type_key: "image_detection", scene_mode: false },
  entity_scope: "tasks",
  available_entity_scopes: ["tasks", "objects"],
  columns: [
    { key: "display_id", label: "编号", group: "任务" },
    { key: "file_name", label: "文件", group: "任务" },
    { key: "status", label: "状态", group: "任务" },
  ],
  default_columns: ["display_id", "file_name", "status"],
  sort_fields: [
    { value: "task.created_at", label: "创建时间" },
    { value: "task.updated_at", label: "更新时间" },
  ],
  filter_fields: [
    {
      key: "task.keyword",
      value_type: "text",
      label: "任务或文件",
      group: "任务",
      operators: ["contains"],
    },
    {
      key: "task.status",
      value_type: "select",
      label: "状态",
      group: "任务",
      operators: ["eq", "in"],
      options: [{ label: "待标注", value: "pending" }],
    },
  ],
  metrics: [],
  tool_units: [],
  builtin_views: ["all"],
};

function makeProfiles() {
  const store = new Map();
  return new Profiles(
    {
      getItem: async (k) => store.get(k) ?? null,
      setItem: async (k, v) => {
        store.set(k, v);
      },
    },
    { available: async () => false },
  );
}

async function setupServer(t) {
  const state = {
    accessOk: true,
    dropWrite: false,
    writeError: null,
    readBackError: null,
    views: [
      {
        id: null,
        key: "all",
        project_id: projectId,
        owner_id: null,
        name: "全部任务",
        visibility: "project",
        entity_scope: "tasks",
        filter_json: {},
        sort_json: [{ field: "task.created_at", direction: "asc" }],
        columns_json: ["display_id", "file_name", "status"],
        builtin: true,
        result_count: 1,
        task_count: 1,
        invalid_fields: [],
      },
      {
        id: ownViewId,
        key: null,
        project_id: projectId,
        owner_id: actor.id,
        name: "我的待查",
        visibility: "private",
        entity_scope: "tasks",
        filter_json: {},
        sort_json: [{ field: "task.created_at", direction: "asc" }],
        columns_json: ["display_id", "file_name"],
        builtin: false,
        result_count: 1,
        task_count: 1,
        created_at: "2026-12-30T01:00:00Z",
        updated_at: "2026-12-30T01:00:00Z",
        invalid_fields: [],
      },
      {
        id: sharedViewId,
        key: null,
        project_id: projectId,
        owner_id: otherUserId,
        name: "项目共享视图",
        visibility: "project",
        entity_scope: "tasks",
        filter_json: {},
        sort_json: [{ field: "task.updated_at", direction: "desc" }],
        columns_json: ["display_id", "status"],
        builtin: false,
        result_count: 1,
        task_count: 1,
        created_at: "2026-12-30T01:00:00Z",
        updated_at: "2026-12-30T01:00:00Z",
        invalid_fields: [],
      },
    ],
    notifications: [
      {
        id: noticeUnreadId,
        type: "task.rejected",
        target_type: "task",
        target_id: taskId,
        payload: { project_id: projectId, task_display_id: "T-1", actor_name: "审核员乙" },
        created_at: "2026-12-30T02:00:00Z",
        read_at: null,
      },
      {
        id: noticeReadId,
        type: "task.approved",
        target_type: "task",
        target_id: taskId,
        payload: { project_id: projectId, task_display_id: "T-2", actor_name: "审核员乙" },
        created_at: "2026-12-30T01:00:00Z",
        read_at: "2026-12-30T01:30:00Z",
      },
    ],
    preferences: [
      { type: "task.approved", in_app: true, email: false, toast: false, external_channels: {} },
      { type: "task.rejected", in_app: true, email: false, toast: true, external_channels: {} },
    ],
    writes: [],
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = req.method;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const reply = (code, data) => {
      if (code === 204) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    const isWrite =
      method === "PATCH" ||
      method === "PUT" ||
      method === "DELETE" ||
      (method === "POST" && !path.endsWith("/query"));
    if (isWrite) {
      state.writes.push({ method, path, body });
      if (state.dropWrite) return res.destroy();
      if (state.writeError) {
        const [code, detail] = state.writeError;
        state.writeError = null;
        return reply(code, { detail });
      }
    }

    if (method === "GET" && path === "/auth/me") return reply(200, actor);
    if (method === "GET" && path === "/projects/query")
      return reply(200, { items: [projectRow], total: 1, next_cursor: null, has_more: false });
    if (method === "GET" && path === `/projects/${projectId}/access`) {
      if (!state.accessOk) return reply(403, { detail: "Forbidden" });
      return reply(200, {
        user_id: actor.id,
        project_id: projectId,
        is_manager: false,
        capabilities: ["project.read", "task.read"],
      });
    }
    if (method === "GET" && path === `/projects/${projectId}/data-manager/schema`)
      return reply(200, schema);
    if (method === "POST" && path === `/projects/${projectId}/tasks/query`)
      return reply(200, {
        items: [
          {
            id: taskId,
            project_id: projectId,
            display_id: "T-1",
            file_name: "frame_01.jpg",
            status: "pending",
            prediction_count: 0,
            created_at: "2026-12-30T00:00:00Z",
          },
        ],
        total: 1,
        next_cursor: null,
        has_more: false,
      });

    if (method === "GET" && path === `/projects/${projectId}/task-views`) {
      if (state.readBackError) {
        const [code, detail] = state.readBackError;
        state.readBackError = null;
        return reply(code, { detail });
      }
      const scope = url.searchParams.get("entity_scope") ?? "tasks";
      return reply(200, { items: state.views.filter((v) => v.entity_scope === scope) });
    }
    if (method === "POST" && path === `/projects/${projectId}/task-views`) {
      if (
        state.views.some(
          (v) =>
            v.visibility === "private" &&
            v.owner_id === actor.id &&
            v.entity_scope === body.entity_scope &&
            v.name === body.name,
        )
      ) {
        return reply(409, { detail: "Task view name already exists" });
      }
      const created = {
        id: createdViewId,
        key: null,
        project_id: projectId,
        owner_id: actor.id,
        name: body.name,
        visibility: body.visibility,
        entity_scope: body.entity_scope,
        filter_json: body.filter_json,
        sort_json: body.sort_json,
        columns_json: body.columns_json,
        builtin: false,
        result_count: 1,
        task_count: 1,
        created_at: "2026-12-30T03:00:00Z",
        updated_at: "2026-12-30T03:00:00Z",
        invalid_fields: [],
      };
      state.views.push(created);
      return reply(201, created);
    }
    const viewMatch = path.match(/^\/projects\/[^/]+\/task-views\/([^/]+)(\/copy)?$/);
    if (viewMatch) {
      const [, viewId, isCopy] = viewMatch;
      const idx = state.views.findIndex((v) => v.id === viewId);
      if (idx < 0) return reply(404, { detail: "Task view not found" });
      const current = state.views[idx];
      if (method === "GET" && !isCopy) return reply(200, current);
      if (method === "POST" && isCopy) {
        const copied = {
          ...current,
          id: copiedViewId,
          owner_id: actor.id,
          visibility: body.visibility ?? "private",
          name: body.name ?? `${current.name} 副本`,
          updated_at: "2026-12-30T04:00:00Z",
        };
        state.views.push(copied);
        return reply(201, copied);
      }
      if (method === "PATCH") {
        if (current.visibility !== "private" || current.owner_id !== actor.id)
          return reply(403, { detail: "Only the view owner can edit it" });
        const nextName = body.name ?? current.name;
        if (
          nextName !== current.name &&
          state.views.some(
            (v) => v.id !== viewId && v.visibility === "private" && v.name === nextName,
          )
        ) {
          return reply(409, { detail: "Task view name already exists" });
        }
        const updated = {
          ...current,
          name: nextName,
          filter_json: body.filter_json ?? current.filter_json,
          sort_json: body.sort_json ?? current.sort_json,
          columns_json: body.columns_json ?? current.columns_json,
          updated_at: "2026-12-30T05:00:00Z",
        };
        state.views[idx] = updated;
        return reply(200, updated);
      }
      if (method === "DELETE") {
        if (current.visibility !== "private" || current.owner_id !== actor.id)
          return reply(403, { detail: "Only the view owner can edit it" });
        state.views.splice(idx, 1);
        return reply(204);
      }
    }

    if (method === "GET" && path === "/notifications") {
      const unreadOnly = url.searchParams.get("unread_only") === "true";
      const unread = state.notifications.filter((n) => n.read_at == null).length;
      const items = unreadOnly
        ? state.notifications.filter((n) => n.read_at == null)
        : state.notifications;
      return reply(200, {
        items,
        unread,
        total: state.notifications.length,
        has_more: false,
        next_cursor: null,
      });
    }
    if (method === "GET" && path === "/notifications/unread-count") {
      const unread = state.notifications.filter((n) => n.read_at == null).length;
      return reply(200, { unread });
    }
    const readMatch = path.match(/^\/notifications\/([^/]+)\/read$/);
    if (method === "POST" && readMatch) {
      const item = state.notifications.find((n) => n.id === readMatch[1] && n.read_at == null);
      if (!item) return reply(404, { detail: "Notification not found or already read" });
      item.read_at = "2026-12-30T06:00:00Z";
      return reply(200, { ok: true });
    }
    if (method === "POST" && path === "/notifications/mark-all-read") {
      let updated = 0;
      for (const n of state.notifications) {
        if (n.read_at == null) {
          n.read_at = "2026-12-30T06:00:00Z";
          updated++;
        }
      }
      return reply(200, { updated });
    }
    if (method === "POST" && path === "/notifications/clear-read") {
      const before = state.notifications.length;
      state.notifications = state.notifications.filter((n) => n.read_at == null);
      return reply(200, { deleted: before - state.notifications.length });
    }
    const delNoticeMatch = path.match(/^\/notifications\/([^/]+)$/);
    if (method === "DELETE" && delNoticeMatch) {
      const idx = state.notifications.findIndex((n) => n.id === delNoticeMatch[1]);
      if (idx < 0) return reply(404, { detail: "Notification not found" });
      state.notifications.splice(idx, 1);
      return reply(200, { ok: true });
    }
    if (method === "GET" && path === "/notification-preferences") {
      return reply(200, { items: state.preferences });
    }
    if (method === "GET" && path === "/notification-channels") {
      return reply(200, { items: [] });
    }
    if (method === "PUT" && path === "/notification-preferences") {
      const entry = state.preferences.find((p) => p.type === body?.type);
      if (!entry) return reply(400, { detail: `unknown notification type: ${body?.type}` });
      if (typeof body.in_app === "boolean") entry.in_app = body.in_app;
      if (typeof body.toast === "boolean") entry.toast = body.toast;
      return reply(200, { ok: true });
    }
    reply(404, { detail: `unhandled ${method} ${path}` });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const app = new Client(makeProfiles(), () => {});
  await app.start({ YOAO_BASE_URL: url, YOAO_API_KEY: "test-key" });
  return { app, state, url };
}

async function pickOption(app, matcher) {
  assert.equal(app.panel, "options", `expected options menu, got ${app.panel} (${app.error})`);
  const idx = app.picker.menu.items.findIndex((item) =>
    typeof matcher === "string" ? item.label === matcher : matcher.test(item.label),
  );
  assert.ok(
    idx >= 0,
    `option ${matcher} not found in ${app.picker.menu.items.map((i) => i.label)}`,
  );
  await app.pressOption(idx);
}

test("private views: create, update, rename, copy shared, delete with local summary and read-back", async (t) => {
  const { app, state } = await setupServer(t);
  await app.key("enter");
  assert.equal(app.screen.kind, "tasks");

  await app.key("v");
  await pickOption(app, "保存当前查询为私有视图");
  assert.equal(app.panel, "prompt");
  await app.submit("待检夜景");
  assert.equal(app.display.kind, "confirm");
  assert.match(JSON.stringify(app.display.items), /本地参数摘要/);
  assert.equal(pageActions(app.display, false).find(([k]) => k === "y")?.[1], "确认保存");
  await Promise.all([app.key("y"), app.key("y")]);
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].method, "POST");
  assert.equal(state.writes[0].body.visibility, "private");
  assert.equal(state.writes[0].body.name, "待检夜景");
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已保存并核验/);
  assert.equal(app.screen.query.view, "待检夜景");
  await app.key("escape");
  assert.equal(app.display.kind, "tasks");

  await app.key("v");
  await pickOption(app, "管理我的私有视图");
  await pickOption(app, "我的待查");
  await pickOption(app, "用当前查询更新此视图");
  assert.equal(app.display.kind, "confirm");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "PATCH");
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已更新并核验/);
  assert.equal(app.screen.query.view, "我的待查");
  await app.key("escape");

  await app.key("v");
  await pickOption(app, "管理我的私有视图");
  await pickOption(app, "我的待查");
  await pickOption(app, "重命名此视图");
  await app.submit("我的待查-新");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "PATCH");
  assert.deepEqual(state.writes.at(-1).body, { name: "我的待查-新" });
  assert.equal(app.display.kind, "receipt");
  assert.equal(app.screen.query.view, "我的待查-新");
  await app.key("escape");

  await app.key("v");
  await pickOption(app, "复制共享视图为私有视图");
  await pickOption(app, "项目共享视图");
  await app.submit("我的共享副本");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "POST");
  assert.match(state.writes.at(-1).path, /\/copy$/);
  assert.deepEqual(state.writes.at(-1).body, { name: "我的共享副本", visibility: "private" });
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已复制并核验/);
  await app.key("escape");

  await app.key("v");
  await pickOption(app, "管理我的私有视图");
  await pickOption(app, "我的待查-新");
  await pickOption(app, "删除此私有视图");
  assert.match(JSON.stringify(app.display.items), /不可撤销/);
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "DELETE");
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已删除并核验/);
  assert.equal(app.screen.query.view, "自定义");
});

test("private views: cancel, name validation, permission rejection, stale updated_at, 409/404, uncertain drop, and read-back failure", async (t) => {
  const { app, state } = await setupServer(t);
  await app.key("enter");

  assert.throws(() => validateViewName("   "), /不能为空|请输入/);
  assert.throws(() => validateViewName("a".repeat(121)), /120/);
  assert.throws(() => validateViewName("bad\x1bname"), /控制字符/);

  const shared = state.views.find((v) => v.id === sharedViewId);
  const builtin = state.views[0];
  assert.throws(
    () => updatePrivateViewReview(app.screen.project, schema, app.screen.query, actor, shared),
    /创建者/,
  );
  assert.throws(
    () => renamePrivateViewReview(app.screen.project, schema, actor, shared, "新名"),
    /创建者/,
  );
  assert.throws(() => deletePrivateViewReview(app.screen.project, schema, actor, shared), /创建者/);
  assert.throws(
    () => copyToPrivateViewReview(app.screen.project, schema, actor, builtin, "副本"),
    /内置视图/,
  );

  await app.key("v");
  await pickOption(app, "保存当前查询为私有视图");
  await app.submit("取消测试");
  assert.equal(app.display.kind, "confirm");
  await app.key("j");
  assert.equal(app.display.kind, "confirm");
  await app.key("enter");
  assert.equal(app.panel, "info");
  await app.key("escape");
  assert.equal(app.display.kind, "confirm");
  await app.key("escape");
  assert.equal(app.display.kind, "tasks");
  assert.equal(state.writes.length, 0);

  await app.key("v");
  await pickOption(app, "管理我的私有视图");
  await pickOption(app, "我的待查");
  await pickOption(app, "用当前查询更新此视图");
  state.views.find((v) => v.id === ownViewId).updated_at = "2026-12-30T09:99:99Z";
  await app.key("y");
  assert.match(app.error, /状态已过期/);
  assert.equal(state.writes.length, 0);
  assert.equal(app.display.kind, "tasks");

  await app.key("v");
  await pickOption(app, "保存当前查询为私有视图");
  await app.submit("我的待查");
  await app.key("y");
  assert.match(app.error, /同名视图已存在/);
  assert.equal(app.display.kind, "tasks");
  assert.equal(app.screen.kind, "tasks");

  await app.key("v");
  await pickOption(app, "管理我的私有视图");
  await pickOption(app, "我的待查");
  await pickOption(app, "删除此私有视图");
  state.writeError = [404, "Task view not found"];
  await app.key("y");
  assert.match(app.error, /视图不存在或已被删除/);
  assert.equal(app.screen.kind, "tasks");

  await app.key("v");
  await pickOption(app, "保存当前查询为私有视图");
  await app.submit("断线测试");
  state.dropWrite = true;
  const writesBefore = state.writes.length;
  await app.key("y");
  assert.match(app.error, /待核对/);
  assert.equal(app.display.kind, "tasks");
  assert.equal(state.writes.length, writesBefore + 1);
  state.dropWrite = false;
  await app.key("y");
  assert.equal(state.writes.length, writesBefore + 1);

  await app.key("v");
  await pickOption(app, "保存当前查询为私有视图");
  await app.submit("回读失败视图");
  state.readBackError = [503, "unavailable"];
  await app.key("y");
  assert.equal(app.display.kind, "receipt");
  assert.match(app.error, /操作已提交，但回读刷新失败/);
  await app.key("escape");

  await app.key("v");
  await pickOption(app, "保存当前查询为私有视图");
  await app.submit("失权视图");
  state.accessOk = false;
  const writesBeforeRevoke = state.writes.length;
  await app.key("y");
  assert.equal(state.writes.length, writesBeforeRevoke);
  assert.equal(app.screen.kind, "projects");
});

test("notifications: browsing stays read-only; mark read, mark all read, clear read, delete, stale count, cancel, 404, and drop", async (t) => {
  const { app, state } = await setupServer(t);
  await app.key("n");
  assert.equal(app.display.kind, "desk");
  assert.equal(app.display.title, "全部通知");
  assert.equal(state.writes.length, 0);
  assert.ok(pageActions(app.display, false).some(([k, label]) => k === "a" && label === "操作"));

  await app.key("a");
  await pickOption(app, "标记当前通知为已读");
  assert.equal(app.display.kind, "confirm");
  await app.key("escape");
  assert.equal(app.display.kind, "desk");
  assert.equal(app.display.title, "全部通知");
  assert.equal(state.writes.length, 0);

  await app.key("a");
  await pickOption(app, "标记当前通知为已读");
  await app.key("y");
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].method, "POST");
  assert.equal(state.writes[0].path, `/notifications/${noticeUnreadId}/read`);
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.summary, /当前剩余未读 0 条/);
  await app.key("escape");
  assert.equal(app.display.kind, "desk");
  assert.equal(app.display.items[0].values.status, "已读");
  assert.match(app.display.summary, /未读 0 条/);

  await app.key("a");
  assert.ok(!app.picker.menu.items.some((i) => i.label === "标记当前通知为已读"));
  assert.ok(!app.picker.menu.items.some((i) => i.label === "全部未读标为已读"));
  await app.key("escape");
  assert.ok(markAllReadReview(0, actor).blocked);

  state.notifications.unshift({
    id: "40000000-0000-4000-8000-000000000023",
    type: "job.completed",
    target_type: "async_job",
    target_id: taskId,
    payload: {},
    created_at: "2026-12-30T07:00:00Z",
    read_at: null,
  });
  await app.key("r");
  await app.key("a");
  await pickOption(app, "全部未读标为已读");
  state.notifications.unshift({
    id: "40000000-0000-4000-8000-000000000024",
    type: "job.failed",
    target_type: "async_job",
    target_id: taskId,
    payload: {},
    created_at: "2026-12-30T07:05:00Z",
    read_at: null,
  });
  const writesBeforeStale = state.writes.length;
  await app.key("y");
  assert.match(app.error, /未读通知数量已变化/);
  assert.equal(state.writes.length, writesBeforeStale);
  assert.equal(app.display.kind, "desk");

  await app.key("r");
  await app.key("a");
  await pickOption(app, "全部未读标为已读");
  await app.key("y");
  assert.equal(state.writes.at(-1).path, "/notifications/mark-all-read");
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.summary, /更新 2 条 · 当前未读 0 条/);
  await app.key("escape");
  assert.match(app.display.summary, /未读 0 条/);

  await app.key("a");
  await pickOption(app, "删除当前通知");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "DELETE");
  assert.equal(app.display.kind, "receipt");
  await app.key("escape");
  assert.equal(app.display.items.length, 3);

  await app.key("a");
  await pickOption(app, "清空所有已读通知");
  await app.key("y");
  assert.equal(state.writes.at(-1).path, "/notifications/clear-read");
  assert.equal(app.display.kind, "receipt");
  await app.key("escape");
  assert.equal(app.display.items.length, 0);

  state.notifications.push({
    id: noticeUnreadId,
    type: "task.rejected",
    target_type: "task",
    target_id: taskId,
    payload: {},
    created_at: "2026-12-30T08:00:00Z",
    read_at: null,
  });
  await app.key("r");
  await app.key("a");
  await pickOption(app, "标记当前通知为已读");
  state.notifications[0].read_at = "2026-12-30T08:01:00Z";
  await app.key("y");
  assert.match(app.error, /已标为已读/);
  assert.equal(app.display.kind, "desk");
  assert.equal(app.screen.kind, "projects");

  await app.key("a");
  await pickOption(app, "删除当前通知");
  state.dropWrite = true;
  const writesBeforeDrop = state.writes.length;
  await app.key("y");
  assert.match(app.error, /待核对/);
  assert.equal(app.display.kind, "desk");
  assert.equal(state.writes.length, writesBeforeDrop + 1);
  state.dropWrite = false;
  await app.key("y");
  assert.equal(state.writes.length, writesBeforeDrop + 1);
});

test("notification preferences: toggle in_app & toast (PUT), verify stale change, cancel, and read-back", async (t) => {
  const { app, state } = await setupServer(t);
  await app.key("h");
  const prefIdx = app.display.items.findIndex((i) => i.values.name === "通知设置");
  assert.ok(prefIdx >= 0, "governance menu must list 通知设置");
  app.display.row = prefIdx;
  await app.key("enter");
  assert.equal(app.display.title, "通知偏好");
  assert.equal(app.display.items[0].values.receive, "已开启");

  await app.key("a");
  await pickOption(app, "关闭「接收通知」");
  assert.equal(app.display.kind, "confirm");
  await app.key("escape");
  assert.equal(app.display.title, "通知偏好");
  assert.equal(state.writes.length, 0);

  await app.key("a");
  await pickOption(app, "关闭「接收通知」");
  state.preferences[0].in_app = false;
  await app.key("y");
  assert.match(app.error, /已被其他会话修改/);
  assert.equal(state.writes.length, 0);
  assert.equal(app.display.title, "通知偏好");

  await app.key("r");
  assert.equal(app.display.items[0].values.receive, "已关闭");
  await app.key("a");
  await pickOption(app, "开启「接收通知」");
  await app.key("y");
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].method, "PUT");
  assert.deepEqual(state.writes[0].body, { type: "task.approved", in_app: true });
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已更新并核验/);
  await app.key("escape");
  assert.equal(app.display.title, "通知偏好");
  assert.equal(app.display.items[0].values.receive, "已开启");

  await app.key("a");
  await pickOption(app, "开启「弹出提示」");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "PUT");
  assert.deepEqual(state.writes.at(-1).body, { type: "task.approved", toast: true });
  await app.key("escape");
  assert.equal(app.display.items[0].values.toast, "已开启");
  assert.ok(notificationSettings().title === "通知偏好");
});

test("Session.sender supports PATCH/PUT/DELETE and never transparently retries writes on 401", async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    if (req.url.endsWith("/auth/me")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(actor));
      return;
    }
    if (req.url.endsWith("/unauthorized-write")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "expired" }));
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const session = new Session(url, { method: "password", token: "jwt-1" });
  const signal = new AbortController().signal;
  await session.verify(signal);
  const send = session.sender(signal);
  await send("/patch-test", { name: "x" }, 200, undefined, "PATCH");
  await send("/put-test", { in_app: true }, 200, undefined, "PUT");
  await send("/delete-test", undefined, 204, undefined, "DELETE");
  await assert.rejects(send("/unauthorized-write", {}, 200, undefined, "POST"), { status: 401 });
  assert.deepEqual(
    seen.map((r) => `${r.method} ${r.url}`),
    [
      "GET /api/v1/auth/me",
      "PATCH /api/v1/patch-test",
      "PUT /api/v1/put-test",
      "DELETE /api/v1/delete-test",
      "POST /api/v1/unauthorized-write",
    ],
  );
  session.close();
});
