import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "../src/client.ts";
import { readDesk, workspace } from "../src/features/collaboration.ts";
import { globalSearch } from "../src/features/lookup.ts";
import { HttpFailure } from "../src/runtime/session.ts";
import { infoLines, table } from "../src/ui/table.ts";
import { pageActions, shortcuts } from "../src/ui/actions.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const actor = { id: "00000000-0000-4000-8000-000000000003", role: "employee", edition: "team" };
const access = {
  project_id: projectId,
  user_id: actor.id,
  capabilities: ["project.read", "task.read"],
};
const project = {
  id: projectId,
  name: "道路",
  display_id: "P-1",
  type_label: "图像",
  data_type: "image",
  type_key: "image-det",
};
const hit = {
  id: taskId,
  file_name: "道路.jpg",
  project_id: projectId,
  project_name: project.name,
  display_id: "T-1",
};
const task = {
  ...hit,
  status: "pending",
  created_at: "2026-10-01T00:01:02Z",
  file_type: "image",
  is_labeled: false,
  total_predictions: 0,
  file_url: "https://storage.invalid/original",
  reject_reason: "检查\x1b[2J边界\nAuthorization: Bearer x-private",
};
const results = {
  projects: [project],
  tasks: [hit],
  datasets: [],
  members: [{ id: actor.id, name: "张三", role: "employee", email: "team@example.org" }],
};

function connected(read) {
  const client = new Client({ items: [] }, () => {});
  client.session = { reader: () => read };
  client.actor = actor;
  client.panel = "browse";
  client.screen = { kind: "projects", row: 0, items: [{ id: projectId, title: project.name }] };
  return client;
}

test("the work menu projects role, edition and selected task without borrowing an underlying project", () => {
  const screen = {
    kind: "tasks",
    row: 0,
    items: [{ id: taskId, values: { file_name: hit.file_name } }],
    project: { title: project.name },
    access: { projectId, capabilities: access.capabilities },
  };
  const labels = (identity, desk) => workspace(identity, screen, desk).items.map((x) => x.label);
  const viewer = labels({ ...actor, role: "viewer" });
  assert.ok(viewer.includes("当前任务资料"));
  assert.doesNotMatch(viewer.join(), /队列|我的|讨论|模板|批次/);
  const solo = labels({ ...actor, edition: "personal" });
  assert.ok(solo.includes("我的标注"));
  assert.doesNotMatch(solo.join(), /审核|绩效/);
  assert.ok(labels({ ...actor, role: "project_admin" }).includes("项目模板"));
  assert.doesNotMatch(labels(actor, { kind: "desk" }).join(), /项目讨论|任务资料|项目资料/);
  const selected = workspace(actor, screen).items.find((x) => x.label === "当前任务讨论");
  assert.deepEqual(selected.select().destination, { kind: "discussion", taskId, projectId });
});

test("sidebar jumps between peers without stacking history or granting hidden destinations", async () => {
  const requests = [];
  const c = connected((url) => {
    requests.push(url);
    return results;
  });
  const start = c.screen;
  assert.equal(c.sidebar.current, "projects");
  assert.doesNotMatch(JSON.stringify(c.sidebar.items), /智能与模型|存储管理|系统设置|用户与权限/);
  await c.openNavigation("storage");
  assert.equal(c.display, start);
  assert.deepEqual(requests, []);
  await c.openNavigation("search");
  await c.submit("道路");
  assert.equal(c.display.title, "全局搜索");
  await c.openNavigation("governance");
  assert.equal(c.display.title, "平台治理");
  assert.equal(c.sidebar.current, "governance");
  await c.key("escape");
  assert.equal(c.display, start);
});

test("shortcut help returns to the selected option and cannot intercept a text query", async () => {
  const c = connected(() => assert.fail("help must not send a request"));
  await c.key("w");
  await c.key("down");
  const row = c.picker.row;
  await c.key("?");
  assert.equal(c.panel, "info");
  assert.equal(c.sidebar, undefined);
  await c.key("?");
  assert.equal(c.panel, "options");
  assert.equal(c.picker.row, row);
  await c.key("escape");
  await c.key("f1");
  await c.key("escape");
  assert.equal(c.panel, "browse");
  await c.key("/");
  await c.key("?");
  assert.equal(c.panel, "search");
});

test("search to task validates the current project, shows 0 and false, redacts private fields and restores selection", async () => {
  const requests = [];
  let grant = access;
  const c = connected(async (...args) => {
    requests.push(args);
    if (args[0].startsWith("/search?")) return results;
    if (args[0] === `/projects/${projectId}/access`) return grant;
    if (args[0] === `/tasks/${taskId}`) return task;
    assert.fail("unexpected endpoint");
  });
  const start = c.screen;
  await c.key("k");
  await c.key("escape");
  assert.equal(c.panel, "browse");
  await c.key("k");
  await c.submit("  道路 + 等  ");
  assert.deepEqual(
    c.display.items.map((x) => x.values.kind),
    ["项目", "任务", "成员"],
  );
  assert.equal(c.display.total, null);
  await c.key("down");
  const search = c.display;
  await c.key("enter");
  assert.deepEqual(requests, [
    [`/search?q=${encodeURIComponent("道路 + 等")}&limit=5`],
    [`/projects/${projectId}/access`],
    [`/tasks/${taskId}`],
  ]);
  const values = Object.fromEntries(
    c.display.items.map((row) => [row.values.label, row.values.value]),
  );
  assert.equal(values.预测数, "0");
  assert.equal(values.是否已标注, "否");
  assert.doesNotMatch(JSON.stringify(c.display.items), /storage.invalid|x-private|\[2J/);
  assert.equal(c.display.items.find((row) => row.link?.kind === "discussion").link.taskId, taskId);
  await c.key("escape");
  assert.equal(c.display, search);
  assert.equal(c.display.items[c.display.row].values.name, hit.file_name);
  await c.key("escape");
  assert.equal(c.display, start);
  await c.key("k");
  await c.submit("道路");
  await c.key("down");
  await c.key("enter");
  grant = { ...access, capabilities: ["project.read"] };
  await c.key("r");
  assert.match(c.error, /权限/);
  assert.equal(c.display.title, "全局搜索");
  assert.equal(c.display.items[c.display.row].values.name, hit.file_name);
  assert.equal(requests.at(-1)[0], `/projects/${projectId}/access`);
  await c.key("escape");
  assert.equal(c.display, start);
});

test("search bounds count Unicode characters; personal results exclude members and mismatched identities fail closed", async () => {
  const term = "𠮷".repeat(64);
  assert.throws(() => globalSearch(term + "a"), /64/);
  assert.throws(() => globalSearch(" \t"));
  const page = await readDesk(
    async () => results,
    { ...actor, edition: "personal" },
    globalSearch(term),
  );
  assert.doesNotMatch(JSON.stringify(page), /team@example.org/);
  await assert.rejects(
    readDesk(
      async () => ({ ...results, tasks: [{ ...hit, id: "../me" }] }),
      actor,
      globalSearch("x"),
    ),
    /ID/,
  );
  await assert.rejects(
    readDesk(async () => ({ ...results, datasets: null }), actor, globalSearch("x")),
    /格式/,
  );
  const subject = page.items[1].link;
  await assert.rejects(
    readDesk(
      async (path) => (path.endsWith("/access") ? access : { ...task, project_id: actor.id }),
      actor,
      subject,
    ),
    /项目不符/,
  );
  const paths = [];
  await assert.rejects(
    readDesk(
      async (path) => {
        paths.push(path);
        return { ...access, capabilities: ["project.read"] };
      },
      actor,
      subject,
    ),
    /无权/,
  );
  assert.deepEqual(paths, [`/projects/${projectId}/access`]);
});

test("governance, jobs, notifications and search return one level and never inherit a hidden project", async () => {
  const calls = [];
  const c = connected(async (path) => {
    calls.push(path);
    if (path.startsWith("/search?")) return results;
    return { items: [], total: 0, unread: 0, has_more: false, next_cursor: null };
  });
  c.screen = { kind: "tasks", project: { id: projectId }, marked: new Set([taskId]) };
  await c.key("h");
  assert.doesNotMatch(JSON.stringify(c.sidebar.items), /Data Manager|项目协作|当前任务/);
  await c.key("down");
  const selected = c.display;
  await c.key("j");
  assert.doesNotMatch(c.picker.menu.items.map((row) => row.label).join(), /训练作业|视频跟踪/);
  await c.key("enter");
  const jobs = c.display;
  assert.equal(jobs.kind, "jobList");
  await c.key("i");
  assert.equal(c.panel, "info");
  assert.match(infoLines(c.display, 75).join(""), /暂无记录/);
  await c.key("escape");
  assert.equal(new URL(calls[0], "https://example.org").searchParams.has("project_id"), false);
  await c.key("n");
  const inbox = c.display;
  assert.equal(inbox.title, "全部通知");
  await c.key("k");
  await c.submit("道路");
  assert.equal(c.display.title, "全局搜索");
  for (const expected of [inbox, jobs, selected]) {
    await c.key("escape");
    assert.equal(c.display, expected);
  }
  await c.key("c");
  assert.equal(c.panel, "servers");
  await c.key("escape");
  assert.equal(c.display.row, 1);
  await c.key("escape");
  assert.deepEqual([...c.display.marked], [taskId]);
  await c.key("j");
  await c.key("enter");
  assert.equal(
    new URL(calls.at(-1), "https://example.org").searchParams.get("project_id"),
    projectId,
  );
});

test("a refused child preserves its caller, while access loss on refresh removes the denied page", async () => {
  let denied = 403;
  const c = connected(async (path) => {
    if (path.startsWith("/notifications") && !denied)
      return { items: [], total: 0, unread: 0, has_more: false, next_cursor: null };
    throw new HttpFailure(denied, "不可访问");
  });
  await c.key("h");
  await c.key("down");
  const selected = c.display;
  await c.key("j");
  await c.key("enter");
  assert.match(c.error, /不可访问/);
  assert.equal(c.panel, "browse");
  assert.equal(c.display, selected);
  denied = 0;
  await c.key("n");
  assert.notEqual(c.display, selected);
  denied = 404;
  await c.key("r");
  assert.match(c.error, /不可访问/);
  assert.equal(c.display, selected);
  assert.equal(c.display.row, 1);
});

test("a clock-only health change updates the visible detail and is caught up on return", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let reads = 0;
  const c = connected(async (path) => {
    if (path.startsWith("/notifications"))
      return { items: [], total: 0, unread: 0, has_more: false, next_cursor: null };
    assert.fail(path);
  });
  const content = (now) => ({
    items: [2000, 3000].map((at) => ({
      id: String(at),
      values: { status: now >= at ? "已过期" : "探测通过" },
      facts: [{ label: "状态", value: now >= at ? "已过期" : "探测通过" }],
    })),
    columns: [["status", "状态"]],
    nextCursor: null,
    total: 2,
    expiration: now >= 3000 ? undefined : { at: now < 2000 ? 2000 : 3000, update: content },
  });
  c.extra = await readDesk(assert.fail, actor, {
    title: "节点观测",
    async load() {
      reads++;
      return content(Date.now());
    },
  });
  await c.key("i");
  t.mock.timers.tick(1000);
  assert.match(infoLines(c.display, 80).join(""), /已过期/);
  await c.key("escape");
  await c.key("down");
  await c.key("n");
  t.mock.timers.tick(1000);
  assert.equal(c.display.title, "全部通知");
  await c.key("escape");
  assert.equal(c.display.row, 1);
  assert.equal(c.display.items[1].values.status, "已过期");
  assert.equal(reads, 1);
});

test("narrow tables keep the identifier and status beside trailing fields and expose the full summary", async () => {
  const c = connected(assert.fail);
  await c.key("h");
  const desk = c.display;
  desk.columns = [
    ["name", "名称"],
    ["summary", "摘要"],
    ["status", "状态"],
    ["value", "结果"],
  ];
  desk.items = [
    { id: "1", values: { name: "服务甲", status: "离线", value: "无读数" }, facts: [] },
  ];
  desk.counts = "活跃成员 18 · 离线 1 · 平台角色 4 · 邀请 31 · 待接受 7 · 已撤销 12";
  const grid = table(desk, 60, 1);
  assert.deepEqual(grid.data[0], { name: "服务甲", status: "离线", value: "无读数" });
  assert.match(infoLines(desk, 40).join(""), /已撤销 12/);
  const help = shortcuts(desk, 75, pageActions(desk, false), false, []).flat(2).join("");
  assert.match(help, /作业中心/);
  assert.doesNotMatch(help, /分派|导出|存储管理|模型与学习/);
});

test("short detail pages never skip fields and resume from the visible line after a resize", async () => {
  const c = connected(assert.fail);
  await c.key("i");
  c.infoLimit = 22;
  await c.key("pagedown", 6);
  assert.equal(c.infoLine, 6);
  await c.key("pagedown", 6);
  assert.equal(c.infoLine, 12);
  c.infoLimit = 8;
  await c.key("up");
  assert.equal(c.infoLine, 7);
  await c.key("pageup", 20);
  assert.equal(c.infoLine, 0);
});

test("a cancelled search cannot replace a newer result, even if the response arrives later", async () => {
  const { promise, resolve } = Promise.withResolvers();
  const start = Promise.withResolvers();
  const c = connected(async (path) => {
    if (path.includes("q=old")) {
      start.resolve();
      return promise;
    }
    return { ...results, tasks: [], projects: [], members: [] };
  });
  await c.key("k");
  const pending = c.submit("old");
  await start.promise;
  await c.key("escape");
  await c.submit("new");
  resolve(results);
  await pending;
  assert.match(c.display.summary, /new/);
  assert.deepEqual(c.display.items, []);
});

test("navigation preserves cursor anchors, rejects cycles and resets unread scope without writing", async () => {
  const calls = [];
  const c = connected(async (...args) => {
    assert.equal(args.length, 1);
    const url = new URL(args[0], "https://example.org");
    assert.equal(url.pathname, "/notifications");
    const cursor = url.searchParams.get("cursor");
    const only = url.searchParams.get("unread_only") === "true";
    calls.push({ only, cursor });
    const id = cursor ? taskId : actor.id;
    const item = {
      id,
      type: "task.rejected",
      target_type: "task",
      target_id: taskId,
      read_at: null,
      created_at: task.created_at,
    };
    return {
      items: [item],
      has_more: !only,
      unread: 1,
      total: cursor ? null : 3,
      next_cursor: only ? null : cursor === "a +" ? "b" : "a +",
    };
  });
  await c.key("n");
  await c.key("right");
  assert.equal(c.display.total, 3);
  await c.key("right");
  assert.match(c.error, /游标/);
  assert.equal(c.display.cursor, "a +");
  await c.key("left");
  await c.key("right");
  await c.key("0");
  await c.key("right");
  await c.key("f");
  await c.key("down");
  await c.key("enter");
  assert.deepEqual(
    calls.map((x) => x.cursor),
    [null, "a +", "b", null, "a +", null, "a +", null],
  );
  assert.equal(calls.at(-1).only, true);
  assert.equal(c.display.total, 1);
  assert.equal(c.display.hasMore, false);
  await c.key("escape");
  assert.equal(c.display.kind, "projects");
});
