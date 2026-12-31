import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { Client } from "../src/client.ts";
import { Profiles } from "../src/runtime/profiles.ts";
import { selectedTasks, toggleTask } from "../src/features/commands.ts";
import { review } from "../src/features/operations.ts";

const project = { id: "project", title: "项目" };
const actor = { id: "owner", name: "管理员", role: "super_admin", edition: "team" };
const capabilities = [
  "project.read",
  "project.manage",
  "member.read",
  "member.manage",
  "export.annotations",
  "task.read",
];
const empty = { items: [], total: 0, next_cursor: null, has_more: false };
const sheet = {
  title: "分派",
  columns: [["title", "任务"]],
  items: [{ id: "task-a", values: { title: "甲" }, facts: [] }],
  summary: "2 个任务",
};
const selection = () => ({
  kind: "tasks",
  project,
  marked: new Set(["task-a", "task-b"]),
  access: { projectId: project.id, isManager: true, isPersonal: false, capabilities },
  schema: { entity_scope: "tasks", columns: [], sort_fields: [], filter_fields: [] },
  query: { search: "", filter_json: {}, sort_json: [], columns_json: [] },
  history: [],
  cursor: null,
  row: 0,
  offset: 0,
  items: sheet.items,
});
const jobId = "58b22063-66b6-4e94-8bf1-a1b7551fcd0a";

async function fixture(t) {
  const data = new Map();
  const io = { getItem: async (k) => data.get(k) ?? null, setItem: async (k, v) => data.set(k, v) };
  const profiles = () => new Profiles(io, { available: async () => false });
  const env = { manager: true, code: 200, drop: false, requests: [], jobReads: 0, jobStatus: 404 };
  const server = createServer(async (req, res) => {
    const path = req.url.split("?")[0];
    const reply = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path.endsWith("/auth/me")) return reply(200, actor);
    if (path.endsWith("/access"))
      return reply(200, {
        user_id: actor.id,
        project_id: project.id,
        is_manager: env.manager,
        capabilities: env.manager ? capabilities : ["project.read"],
      });
    if (path.endsWith("/query")) return reply(200, empty);
    if (path.endsWith("/async-jobs/" + jobId)) {
      env.jobReads++;
      return reply(env.jobStatus, {
        id: jobId,
        kind: "export",
        project_id: null,
        status: "running",
        progress_pct: 25,
        result: {},
        created_at: "2026-12-30T04:00:00Z",
      });
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    env.requests.push({ path, body: JSON.parse(body), key: req.headers["idempotency-key"] });
    if (env.drop) return res.destroy();
    reply(env.code, { job_id: jobId });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const app = new Client(profiles(), () => {});
  await app.start({ YOAO_BASE_URL: url, YOAO_API_KEY: "key" });
  const target = selection();
  app.screen = target;
  const assignment = () => {
    app.extra = review(target, {
      kind: "assignment",
      sheet,
      apply: async (send) => {
        await send(
          "/assignment-apply",
          { task_ids: [...target.marked], preview_version: "frozen" },
          200,
        );
        return { ...sheet, summary: "1 成功，1 跳过", succeeded: ["task-a"] };
      },
    });
  };
  const exporting = () => {
    app.extra = review(target, {
      kind: "export",
      sheet,
      submit: async (send, key) =>
        (await send("/export", { task_ids: [...target.marked] }, 202, key)).job_id,
    });
  };
  return { app, env, assignment, exporting, profiles, url };
}

test("only explicit task rows: 0, 1, duplicates, 200 and 201; no inference from entities", () => {
  const page = selection();
  page.marked.clear();
  assert.throws(() => selectedTasks(page), /勾选/);
  toggleTask(page.marked, "1");
  page.marked.add("1");
  const frozen = selectedTasks(page);
  assert.deepEqual(frozen.ids, ["1"]);
  for (let i = 2; i <= 200; i++) toggleTask(page.marked, String(i));
  assert.throws(() => toggleTask(page.marked, "201"), /200/);
  assert.equal(selectedTasks(page).ids.length, 200);
  assert.deepEqual(frozen.ids, ["1"]);
  toggleTask(page.marked, "1");
  toggleTask(page.marked, "201");
  assert.doesNotMatch(selectedTasks(page).ids.join(","), /^1,/);
  for (const kind of ["entities", "matches", "projects"])
    assert.throws(() => selectedTasks({ ...page, kind }), /任务列表/);
});

test("a double press on a checkbox toggles once, never drills or confirms a command", async (t) => {
  const { app, env, assignment } = await fixture(t);
  await app.pressRow(0, 1, true);
  await app.pressRow(0, 2, true);
  assert.deepEqual([...app.screen.marked], ["task-b"]);
  assert.equal(app.display.kind, "tasks");
  assert.equal(app.error, "");
  assignment();
  await app.pressRow(0, 1, false);
  await app.pressRow(0, 2, false);
  assert.equal(app.display.kind, "confirm");
  assert.deepEqual(env.requests, []);
});

test("Escape and repeated Enter cannot authorize a write; lost access revokes the preview", async (t) => {
  const { app, env, assignment } = await fixture(t);
  assignment();
  await app.openNavigation("projects");
  assert.equal(app.display.kind, "confirm");
  for (const key of ["j", "c", "k", "l", "n", "h", "w"]) {
    await app.key(key);
    assert.equal(app.panel, "browse");
    assert.equal(app.display.kind, "confirm");
  }
  await app.key("enter");
  await app.key("enter");
  await app.key("escape");
  await app.key("escape");
  assert.equal(app.extra, undefined);
  assert.equal(env.requests.length, 0);
  assignment();
  env.manager = false;
  await app.key("y");
  assert.match(app.error, /权限/);
  assert.equal(app.screen, null);
  assert.equal(app.extra, undefined);
  assert.equal(env.requests.length, 0);
});

test("a double confirmation only sends once and keeps skipped IDs selected after refresh", async (t) => {
  const { app, env, assignment } = await fixture(t);
  assignment();
  await Promise.all([app.key("y"), app.key("y"), app.key("enter")]);
  assert.equal(env.requests.length, 1);
  assert.equal(app.extra.kind, "receipt");
  assert.deepEqual([...app.screen.marked], ["task-b"]);
  assert.equal(app.screen.total, 0);
});

test("a conflicting or unacknowledged assignment consumes the preview and is never replayed", async (t) => {
  const { app, env, assignment } = await fixture(t);
  assignment();
  env.code = 409;
  await app.key("y");
  await app.key("y");
  assert.match(app.error, /重新预览/);
  assert.equal(app.extra, undefined);
  assert.equal(env.requests.length, 1);
  assignment();
  env.drop = true;
  await app.key("y");
  await app.key("y");
  assert.match(app.error, /待核对/);
  await app.key("r");
  assert.equal(env.requests.length, 2);
});

test("an uncertain export reuses its original idempotency key; an acknowledged one only rereads the receipt", async (t) => {
  const { app, env, exporting } = await fixture(t);
  exporting();
  env.drop = true;
  await app.key("y");
  assert.match(app.error, /原幂等键/);
  assert.ok(env.requests[0].key);
  assert.equal(env.requests.length, 1);
  env.drop = false;
  env.code = 202;
  env.jobStatus = 503;
  await app.key("y");
  assert.deepEqual(env.requests[1], env.requests[0]);
  assert.equal(app.extra.detail.ref.id, jobId);
  await app.key("r");
  await app.key("y");
  assert.equal(env.jobReads, 2);
  assert.equal(env.requests.length, 2);
  await app.key("escape");
  exporting();
  env.code = 200;
  await app.key("y");
  assert.notEqual(env.requests[2].key, env.requests[0].key);
  assert.match(app.error, /待核对/);
  assert.equal(env.jobReads, 2);
});

test("visible job polling stops on failure, respects the limit and never cancels a closed job", async (t) => {
  const { app, env, exporting } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  env.code = 202;
  env.jobStatus = 200;
  exporting();
  await app.key("y");
  const tick = async () => {
    const done = Promise.withResolvers();
    app.repaint = () => {
      if (!app.busy) done.resolve();
    };
    t.mock.timers.tick(2500);
    await done.promise;
  };
  await app.key("i");
  t.mock.timers.tick(35000);
  assert.equal(app.busy, "");
  assert.equal(env.jobReads, 1);
  await app.key("escape");
  env.jobStatus = 503;
  await tick();
  assert.equal(app.extra.remaining, 0);
  assert.match(app.error, /503/);
  env.jobStatus = 200;
  await app.key("r");
  for (let i = 0; i < 12; i++) await tick();
  t.mock.timers.tick(35000);
  assert.equal(app.busy, "");
  assert.equal(env.jobReads, 15);
  await app.key("r");
  await app.key("escape");
  t.mock.timers.tick(35000);
  assert.equal(app.extra, undefined);
  assert.equal(app.busy, "");
  assert.equal(env.jobReads, 16);
  assert.equal(env.requests.length, 1);
});

test("a saved receipt survives reauthentication but never follows another account or host", async (t) => {
  const { profiles, url } = await fixture(t);
  const p = profiles();
  await p.load();
  const one = await p.remember(url, "", actor, "password");
  await p.rememberJob(one.id, jobId);
  await p.remember(url, "", actor, "password");
  await p.remember(url, "", { ...actor, id: "another" }, "password");
  await p.remember("https://second.example", "", actor, "password");
  const fresh = profiles();
  await fresh.load();
  assert.deepEqual(
    fresh.items.filter((i) => i.lastJobId).map((i) => [i.id, i.lastJobId]),
    [[one.id, jobId]],
  );
});
